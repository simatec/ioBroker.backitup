import axios from 'axios';

/** Token document as stored in the adapter state and returned by the OAuth proxy */
interface AccessTokens {
    access_token?: string;
    refresh_token?: string;
    /** lifetime in seconds, as delivered by the OAuth endpoint */
    expires_in?: number;
    /** ISO timestamp derived from `expires_in` when the tokens are stored */
    access_token_expires_on?: string;
}

/** Refresh this long before the access token expires */
const REFRESH_MARGIN = 300_000; // 5 minutes
/** Longest wait before the next scheduled check while the token is valid */
const MAX_CHECK_INTERVAL = 600_000; // 10 minutes
/** Quick retries after a failed refresh, before backing off */
const QUICK_RETRIES = 5;
const QUICK_RETRY_DELAY = 30_000; // 30 seconds
/** Upper limit of the backoff for temporary errors (network, DNS, 5xx) */
const MAX_RETRY_DELAY = 1_800_000; // 30 minutes
/** Retry interval when the OAuth service rejected the refresh token */
const REJECTED_RETRY_DELAY = 3_600_000; // 1 hour
/** Timeout of one request to the OAuth service */
const REQUEST_TIMEOUT = 30_000;

class TokenRefresher {
    adapter: ioBroker.Adapter;
    stateName: string;
    refreshTokenTimeout: ioBroker.Timeout | undefined;
    accessToken: AccessTokens | undefined;
    url: string;
    readyPromise: Promise<void>;
    name: string;
    /** The OAuth service refused the refresh token, or there is none: only a new authorization helps */
    needsAuthorization = false;
    /** the refresh request in flight, shared by all callers */
    private refreshPromise: Promise<void> | null = null;
    /** failed refresh attempts in a row */
    private failedAttempts = 0;
    private destroyed = false;

    constructor(adapter: ioBroker.Adapter, stateName: string, oauthURL: string) {
        this.adapter = adapter;
        this.stateName = stateName;
        this.url = oauthURL;
        this.name = stateName.replace('info.', '').replace('Tokens', '').replace('tokens', '');
        this.readyPromise = this.adapter
            .getStateAsync(this.stateName)
            .then(async state => {
                await this.adapter
                    .subscribeStatesAsync(this.stateName)
                    .catch(error => this.adapter.log.error(`Cannot read tokens: ${error}`));

                if (state?.val) {
                    this.accessToken = JSON.parse(state.val as string);
                    if (this.isExpired()) {
                        // Not fatal: the refresh token is usually still valid, refreshTokens() below renews it
                        this.adapter.log.info(`Access token for ${this.name} is expired and will be refreshed`);
                    } else {
                        this.adapter.log.debug(`Access token for ${this.name} found`);
                    }
                } else if (adapter.config.dropboxAccessJson) {
                    adapter.log.warn('Your token will be updated');
                    const response = await axios.post(
                        this.url,
                        { refresh_token: adapter.config.dropboxAccessJson },
                        { timeout: REQUEST_TIMEOUT },
                    );
                    const tokens: AccessTokens | undefined = response.data;
                    if (tokens?.access_token) {
                        tokens.refresh_token ||= adapter.config.dropboxAccessJson;
                        await this.storeTokens(tokens);
                        this.adapter.log.debug(`accessToken for ${this.name} updated`);
                    } else {
                        this.adapter.log.error(`No accessToken for ${this.name} could be refreshed`);
                    }
                    // clear old tokens
                    const obj = await adapter.getForeignObjectAsync(`system.adapter.${adapter.namespace}`);
                    if (obj) {
                        obj.native.dropboxAccessJson = '';
                        await adapter.setForeignObjectAsync(`system.adapter.${adapter.namespace}`, obj);
                    }
                } else {
                    this.adapter.log.error(`No accessToken for ${this.name} found`);
                }

                return this.refreshTokens().catch(error => this.adapter.log.error(`Cannot refresh tokens: ${error}`));
            })
            .catch(error => this.adapter.log.error(`Cannot initialize tokens for ${this.name}: ${error}`));
    }

    destroy(): void {
        this.destroyed = true;
        this.clearRefreshTimeout();
    }

    onStateChange(id: string, state: ioBroker.State | null | undefined): void {
        if (state?.ack && id.endsWith(`.${this.stateName}`)) {
            if (JSON.stringify(this.accessToken) !== state.val) {
                try {
                    // new authorization (or tokens written from outside): start over
                    this.accessToken = JSON.parse(state.val as string);
                    this.failedAttempts = 0;
                    this.needsAuthorization = false;
                    this.refreshTokens().catch(error => this.adapter.log.error(`Cannot refresh tokens: ${error}`));
                } catch (error) {
                    this.adapter.log.error(`Cannot parse tokens: ${error}`);
                    this.accessToken = undefined;
                }
            }
        }
    }

    async getAccessToken(): Promise<string | undefined> {
        await this.readyPromise;
        if (!this.accessToken?.access_token) {
            this.adapter.log.error(`No accessToken for ${this.name} found`);
            return undefined;
        }
        if (this.expiresIn() <= REFRESH_MARGIN && this.accessToken.refresh_token) {
            // expired or about to expire: try to renew it right now instead of giving up
            await this.refreshTokens().catch(error => this.adapter.log.error(`Cannot refresh tokens: ${error}`));
        }
        if (!this.accessToken?.access_token || this.isExpired()) {
            this.adapter.log.error(
                `Access token for ${this.name} is expired and could not be refreshed. If this persists, please make an authorization again`,
            );
            return undefined;
        }
        return this.accessToken.access_token;
    }

    /**
     * Renews the tokens when they expire within the margin and schedules the next check.
     * Concurrent calls share one request.
     */
    refreshTokens(): Promise<void> {
        if (!this.refreshPromise) {
            this.refreshPromise = this.doRefresh().finally(() => {
                this.refreshPromise = null;
            });
        }
        return this.refreshPromise;
    }

    private async doRefresh(): Promise<void> {
        this.clearRefreshTimeout();

        if (!this.accessToken?.refresh_token) {
            this.needsAuthorization = true;
            this.adapter.log.error(`No refreshTokens for ${this.name} found. Please make an authorization again`);
            return;
        }

        if (this.expiresIn() > REFRESH_MARGIN) {
            this.scheduleRefresh(Math.min(this.expiresIn() - REFRESH_MARGIN, MAX_CHECK_INTERVAL));
            return;
        }

        const currentTokens = this.accessToken;
        try {
            const response = await axios.post(this.url, currentTokens, { timeout: REQUEST_TIMEOUT });
            const tokens: AccessTokens | undefined = response.data;
            if (!tokens?.access_token) {
                throw new Error('Response did not include accessToken');
            }
            // The refresh response does not repeat the refresh token: keep the one that was used
            tokens.refresh_token ||= currentTokens.refresh_token;

            if (this.accessToken !== currentTokens) {
                // a new authorization arrived meanwhile: it wins
                this.adapter.log.debug(`Tokens for ${this.name} changed during refresh, result discarded`);
                this.scheduleRefresh(Math.min(Math.max(this.expiresIn() - REFRESH_MARGIN, 0), MAX_CHECK_INTERVAL));
                return;
            }

            await this.storeTokens(tokens);
            this.failedAttempts = 0;
            this.needsAuthorization = false;
            this.adapter.log.debug(`Tokens for ${this.name} updated`);

            this.scheduleRefresh(Math.min(Math.max(this.expiresIn() - REFRESH_MARGIN, 0), MAX_CHECK_INTERVAL));
        } catch (error) {
            if (this.accessToken !== currentTokens) {
                // a new authorization arrived meanwhile: check the new tokens right away
                this.adapter.log.debug(`Tokens for ${this.name} changed during refresh, retrying with the new tokens`);
                this.scheduleRefresh(0);
                return;
            }
            this.failedAttempts++;
            const status = axios.isAxiosError(error) ? error.response?.status : undefined;
            const rejected = status === 400 || status === 401 || status === 403;
            let retryDelay: number;
            if (rejected) {
                this.needsAuthorization = true;
                retryDelay = REJECTED_RETRY_DELAY;
                this.adapter.log.error(
                    `Token refresh for ${this.name} was rejected (status ${status}). Please make an authorization again. Next attempt in ${retryDelay / 60_000} minutes`,
                );
            } else {
                retryDelay =
                    this.failedAttempts <= QUICK_RETRIES
                        ? QUICK_RETRY_DELAY
                        : Math.min(QUICK_RETRY_DELAY * 2 ** (this.failedAttempts - QUICK_RETRIES), MAX_RETRY_DELAY);
                const message = `Token refresh for ${this.name} failed (attempt ${this.failedAttempts}): ${(error as Error).message}. Retrying in ${retryDelay / 1000} seconds`;
                if (this.failedAttempts === QUICK_RETRIES) {
                    this.adapter.log.error(message);
                } else {
                    this.adapter.log.warn(message);
                }
            }
            this.scheduleRefresh(retryDelay);
        }
    }

    private async storeTokens(tokens: AccessTokens): Promise<void> {
        tokens.access_token_expires_on = new Date(Date.now() + (Number(tokens.expires_in) || 0) * 1000).toISOString();
        this.accessToken = tokens;
        await this.adapter.setState(this.stateName, JSON.stringify(tokens), true);
    }

    private expiresIn(): number {
        if (!this.accessToken?.access_token_expires_on) {
            return 0;
        }
        const expiresOn = new Date(this.accessToken.access_token_expires_on).getTime();
        return Number.isNaN(expiresOn) ? 0 : expiresOn - Date.now();
    }

    private isExpired(): boolean {
        return this.expiresIn() <= 0;
    }

    private scheduleRefresh(delay: number): void {
        if (this.destroyed) {
            return;
        }
        this.clearRefreshTimeout();
        this.refreshTokenTimeout = this.adapter.setTimeout(() => {
            this.refreshTokenTimeout = undefined;
            this.refreshTokens().catch(error => this.adapter.log.error(`Cannot refresh tokens: ${error}`));
        }, delay);
    }

    private clearRefreshTimeout(): void {
        if (this.refreshTokenTimeout) {
            this.adapter.clearTimeout(this.refreshTokenTimeout);
            this.refreshTokenTimeout = undefined;
        }
    }

    /**
     * Not referenced anywhere - main.js uses the static overload below. It was missing the `await`
     * on the axios call, so reading `.data` off the pending promise threw every time; added here
     * because the method cannot be typed otherwise, and it is unreachable either way.
     */
    async getAuthUrl(): Promise<string> {
        if (!this.url) {
            throw new Error('No OAuth URL provided');
        }
        try {
            const response = await axios(this.url);
            return response.data.authUrl;
        } catch (error) {
            throw new Error(`Cannot get authorize URL: ${error}`);
        }
    }

    static async getAuthUrl(url: string): Promise<string> {
        if (!url) {
            throw new Error('No OAuth URL provided');
        }
        try {
            const response = await axios(url);
            return response.data.authUrl;
        } catch (error) {
            throw new Error(`Cannot get authorize URL: ${error}`);
        }
    }
}

export default TokenRefresher;
