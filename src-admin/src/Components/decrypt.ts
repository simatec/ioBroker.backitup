/** Prefix of the values that admin and js-controller encrypt with AES-192-CBC */
const AES_192_CBC_PREFIX = '$/aes-192-cbc:';

/**
 * Decrypts a value of `encryptedNative`, e.g. the password of another instance.
 *
 * Same algorithms as in JsonConfig, which does not export them. `window.CryptoJS` is loaded by JsonConfig
 * itself, as BackItUp has encrypted attributes too.
 *
 * @param secret the system secret (`system.config` => `native.secret`)
 * @param value the encrypted value
 * @throws {Error} if the value cannot be decrypted with this secret
 */
export function decrypt(secret: string, value: string): string {
    const isAesSecret = /^[0-9a-f]{48}$/.test(secret);
    if (!value.startsWith(AES_192_CBC_PREFIX)) {
        if (isAesSecret) {
            // Not encrypted yet: older versions of the SQL adapter stored the password as plain text, and
            // newer ones encrypt it only when the instance is started
            return value;
        }
        // with such a secret only the legacy encryption is possible
        let result = '';
        for (let i = 0; i < value.length; i++) {
            result += String.fromCharCode(secret.charCodeAt(i % secret.length) ^ value.charCodeAt(i));
        }
        return result;
    }
    if (!isAesSecret) {
        throw new Error('The system secret does not fit to the encrypted value');
    }

    const { AES, enc, lib } = (window as any).CryptoJS;
    // algorithm:iv:encryptedValue
    const [, iv, ciphertext] = value.split(':', 3);
    const result: string = AES.decrypt(
        lib.CipherParams.create({ ciphertext: enc.Hex.parse(ciphertext) }),
        enc.Hex.parse(secret),
        {
            iv: enc.Hex.parse(iv),
        },
    ).toString(enc.Utf8);
    if (!result) {
        // CryptoJS mostly returns an empty string with a wrong secret instead of throwing
        throw new Error('Wrong system secret');
    }
    return result;
}
