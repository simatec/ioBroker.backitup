/**
 * What BackItUp reports to the system health of admin 8.4 (message `getHealth`, `common.supportedMessages.health`):
 * what only the adapter knows. Admin itself already reports when there is no backup, when the last backup is old or
 * when it failed (from `history.iobrokerLastTime` and `history.iobrokerSuccess`), so that is not repeated here.
 *
 * A finding is a condition, not an event: it is reported as long as it is true, and admin drops it when it is no
 * longer reported. The answer is built from what the adapter found before; while admin waits, only the mount table of
 * the system is read (see networkMount.ts), and no storage is accessed.
 */
import { maskSecret } from './tools';
import type { BackItUpAdapterOptions } from './types';

type Languages = 'en' | 'de' | 'ru' | 'pt' | 'nl' | 'fr' | 'it' | 'es' | 'pl' | 'uk' | 'zh-cn';
type Texts = Record<Languages, string>;

/** One finding, as admin wants it */
export interface HealthFinding {
    check: string;
    severity: 'error' | 'warning' | 'info';
    lens?: 'running' | 'config' | 'devices' | 'security' | 'recovery' | 'tidy';
    subject?: string;
    title: Texts;
    message: Texts;
    link?: string;
}

/** What the adapter knows, see {@link healthFindings} */
export interface HealthInput {
    /** The storages that are switched on in the settings */
    config: Partial<
        Pick<
            BackItUpAdapterOptions,
            'cifsEnabled' | 'ftpEnabled' | 'webdavEnabled' | 'dropboxEnabled' | 'onedriveEnabled' | 'googledriveEnabled'
        >
    >;
    /** The system mounted a network share for the backups, see `hasNetworkBackupDir` */
    backupDirOnNetwork: boolean;
    /** The last check of the free space before a backup (`storageSizeCheck`), null if there was none yet */
    storage: { diskFree: number; ready: boolean } | null;
    /** The OAuth service refused the refresh token of Dropbox, or there is none */
    dropboxRefused: boolean;
    /** The refresh token of OneDrive could not be renewed */
    onedriveRenewFailed: boolean;
    /** The parts that failed in the last run of each backup (`iobroker`, `ccu`) that was made, see {@link partErrors} */
    partErrors: Record<string, Record<string, string>>;
}

/** Admin takes at most 20 findings of an instance */
const MAX_FINDINGS = 20;
/** An error text is cut to this length, admin cuts the whole message at 500 */
const MAX_ERROR = 200;
/** The keys of the config whose values never leave the adapter */
const SECRET_KEY = /pass|token|apikey|accessjson|secret/i;

const LANGUAGES: Languages[] = ['en', 'de', 'ru', 'pt', 'nl', 'fr', 'it', 'es', 'pl', 'uk', 'zh-cn'];

/** Names of the backups, storages and data sources as the user knows them; others are shown as they are */
const LABELS: Record<string, string> = {
    iobroker: 'ioBroker',
    ccu: 'Homematic CCU',
    mount: 'NAS (mount)',
    umount: 'NAS (umount)',
    cifs: 'NAS / Copy',
    ftp: 'FTP',
    webdav: 'WebDAV',
    dropbox: 'Dropbox',
    onedrive: 'OneDrive',
    googledrive: 'Google Drive',
    mysql: 'MySQL',
    pgsql: 'PostgreSQL',
    sqlite: 'SQLite',
    influxDB: 'InfluxDB',
    redis: 'Redis',
    historyDB: 'History',
    javascripts: 'JavaScript',
    zigbee: 'Zigbee',
    zigbee2mqtt: 'Zigbee2MQTT',
    esphome: 'ESPHome',
    nodered: 'Node-RED',
    yahka: 'Yahka',
    grafana: 'Grafana',
    jarvis: 'Jarvis',
};

const TEXTS: Record<string, Texts> = {
    lowDiskSpaceTitle: {
        en: 'Backups that are skipped for lack of disk space',
        de: 'Sicherungen, die wegen Platzmangels ausgelassen werden',
        ru: 'Резервные копии, пропускаемые из-за нехватки места на диске',
        pt: 'Backups ignorados por falta de espaço em disco',
        nl: 'Back-ups die wegens te weinig schijfruimte worden overgeslagen',
        fr: "Sauvegardes ignorées faute d'espace disque",
        it: 'Backup saltati per mancanza di spazio su disco',
        es: 'Copias de seguridad omitidas por falta de espacio en disco',
        pl: 'Kopie zapasowe pomijane z powodu braku miejsca na dysku',
        uk: 'Резервні копії, пропущені через брак місця на диску',
        'zh-cn': '因磁盘空间不足而跳过的备份',
    },
    lowDiskSpace: {
        en: 'Only {free} MB are free on the disk of ioBroker, too little for a backup: BackItUp skips the backups until there is enough space again. Free some space or store the backups on a NAS.',
        de: 'Auf dem Datenträger von ioBroker sind nur {free} MB frei, zu wenig für eine Sicherung: BackItUp lässt die Sicherungen aus, bis wieder genug Platz ist. Platz freigeben oder die Sicherungen auf einem NAS speichern.',
        ru: 'На диске ioBroker свободно только {free} МБ, этого мало для резервной копии: BackItUp пропускает резервное копирование, пока места снова не станет достаточно. Освободить место или хранить резервные копии на NAS.',
        pt: 'Há apenas {free} MB livres no disco do ioBroker, pouco demais para um backup: o BackItUp ignora os backups até haver espaço suficiente novamente. Liberar espaço ou armazenar os backups em um NAS.',
        nl: 'Op de schijf van ioBroker is nog maar {free} MB vrij, te weinig voor een back-up: BackItUp slaat de back-ups over tot er weer genoeg ruimte is. Maak ruimte vrij of sla de back-ups op een NAS op.',
        fr: "Il ne reste que {free} Mo libres sur le disque d'ioBroker, trop peu pour une sauvegarde : BackItUp ignore les sauvegardes jusqu'à ce que l'espace soit de nouveau suffisant. Libérer de l'espace ou enregistrer les sauvegardes sur un NAS.",
        it: "Sul disco di ioBroker sono liberi solo {free} MB, troppo pochi per un backup: BackItUp salta i backup finché non c'è di nuovo spazio sufficiente. Liberare spazio o salvare i backup su un NAS.",
        es: 'Solo quedan {free} MB libres en el disco de ioBroker, demasiado poco para una copia de seguridad: BackItUp omite las copias de seguridad hasta que vuelva a haber espacio suficiente. Liberar espacio o guardar las copias de seguridad en un NAS.',
        pl: 'Na dysku ioBroker jest wolne tylko {free} MB, za mało na kopię zapasową: BackItUp pomija kopie zapasowe, dopóki znowu nie będzie wystarczająco dużo miejsca. Zwolnij miejsce lub zapisuj kopie zapasowe na NAS.',
        uk: 'На диску ioBroker вільно лише {free} МБ, цього замало для резервної копії: BackItUp пропускає резервне копіювання, доки місця знову не стане достатньо. Звільнити місце або зберігати резервні копії на NAS.',
        'zh-cn':
            'ioBroker 所在磁盘仅剩 {free} MB 可用空间，不足以进行备份：BackItUp 会跳过备份，直到空间再次足够。请释放空间或将备份存储到 NAS 上。',
    },
    cloudTokenExpiredTitle: {
        en: 'Cloud storages without a valid authorization',
        de: 'Cloud-Speicher ohne gültige Autorisierung',
        ru: 'Облачные хранилища без действующей авторизации',
        pt: 'Armazenamentos em nuvem sem autorização válida',
        nl: 'Cloudopslag zonder geldige autorisatie',
        fr: 'Stockages cloud sans autorisation valide',
        it: "Archivi cloud senza un'autorizzazione valida",
        es: 'Almacenamientos en la nube sin autorización válida',
        pl: 'Miejsca przechowywania w chmurze bez ważnej autoryzacji',
        uk: 'Хмарні сховища без дійсної авторизації',
        'zh-cn': '没有有效授权的云存储',
    },
    cloudTokenExpired: {
        en: '{target} does not accept the authorization of BackItUp any more, so the backups are not copied there. Authorize {target} again in the settings of BackItUp.',
        de: '{target} akzeptiert die Autorisierung von BackItUp nicht mehr, deshalb werden die Sicherungen nicht dorthin kopiert. {target} in den Einstellungen von BackItUp erneut autorisieren.',
        ru: '{target} больше не принимает авторизацию BackItUp, поэтому резервные копии туда не копируются. Повторно авторизовать {target} в настройках BackItUp.',
        pt: 'O {target} não aceita mais a autorização do BackItUp, por isso os backups não são copiados para lá. Autorizar o {target} novamente nas configurações do BackItUp.',
        nl: '{target} accepteert de autorisatie van BackItUp niet meer, daarom worden de back-ups daar niet naartoe gekopieerd. Autoriseer {target} opnieuw in de instellingen van BackItUp.',
        fr: "{target} n'accepte plus l'autorisation de BackItUp, les sauvegardes n'y sont donc pas copiées. Autoriser à nouveau {target} dans les paramètres de BackItUp.",
        it: "{target} non accetta più l'autorizzazione di BackItUp, quindi i backup non vengono copiati lì. Autorizzare di nuovo {target} nelle impostazioni di BackItUp.",
        es: '{target} ya no acepta la autorización de BackItUp, por lo que las copias de seguridad no se copian allí. Volver a autorizar {target} en la configuración de BackItUp.',
        pl: '{target} nie akceptuje już autoryzacji BackItUp, więc kopie zapasowe nie są tam kopiowane. Autoryzuj ponownie {target} w ustawieniach BackItUp.',
        uk: '{target} більше не приймає авторизацію BackItUp, тому резервні копії туди не копіюються. Повторно авторизувати {target} у налаштуваннях BackItUp.',
        'zh-cn': '{target} 不再接受 BackItUp 的授权，因此备份不会复制到那里。请在 BackItUp 的设置中重新授权 {target}。',
    },
    onlyLocalCopiesTitle: {
        en: 'Backups that are only on this system',
        de: 'Sicherungen, die nur auf diesem System liegen',
        ru: 'Резервные копии, которые есть только на этой системе',
        pt: 'Backups que estão apenas neste sistema',
        nl: 'Back-ups die alleen op dit systeem staan',
        fr: 'Sauvegardes présentes uniquement sur ce système',
        it: 'Backup presenti solo su questo sistema',
        es: 'Copias de seguridad que solo están en este sistema',
        pl: 'Kopie zapasowe przechowywane tylko w tym systemie',
        uk: 'Резервні копії, що є лише в цій системі',
        'zh-cn': '仅保存在本系统上的备份',
    },
    onlyLocalCopies: {
        en: 'BackItUp keeps the backups only in the local backup directory: no NAS, FTP, WebDAV or cloud storage is enabled. If the disk fails, the backups are lost with it.',
        de: 'BackItUp speichert die Sicherungen nur im lokalen Sicherungsverzeichnis: Es ist kein weiterer Speicherort (NAS, FTP, WebDAV oder Cloud) aktiviert. Fällt der Datenträger aus, sind auch die Sicherungen verloren.',
        ru: 'BackItUp хранит резервные копии только в локальном каталоге резервных копий: ни NAS, ни FTP, ни WebDAV, ни облачное хранилище не включены. При отказе диска резервные копии будут потеряны вместе с ним.',
        pt: 'O BackItUp mantém os backups apenas no diretório de backup local: nenhum outro local de armazenamento (NAS, FTP, WebDAV ou nuvem) está ativado. Se o disco falhar, os backups também serão perdidos.',
        nl: 'BackItUp bewaart de back-ups alleen in de lokale back-upmap: er is geen NAS, FTP, WebDAV of cloudopslag ingeschakeld. Als de schijf uitvalt, gaan ook de back-ups verloren.',
        fr: "BackItUp conserve les sauvegardes uniquement dans le répertoire local des sauvegardes : aucun NAS, FTP, WebDAV ou stockage cloud n'est activé. Si le disque tombe en panne, les sauvegardes sont perdues avec lui.",
        it: 'BackItUp conserva i backup solo nella directory di backup locale: non è attivata nessuna posizione di archiviazione NAS, FTP, WebDAV o cloud. Se il disco si guasta, anche i backup vanno persi.',
        es: 'BackItUp guarda las copias de seguridad solo en el directorio local de copias de seguridad: no hay ningún NAS, FTP, WebDAV ni almacenamiento en la nube activado. Si el disco falla, las copias de seguridad se pierden con él.',
        pl: 'BackItUp przechowuje kopie zapasowe tylko w lokalnym katalogu kopii zapasowych: nie włączono NAS, FTP, WebDAV ani miejsca przechowywania w chmurze. Jeśli dysk ulegnie awarii, kopie zapasowe zostaną utracone razem z nim.',
        uk: 'BackItUp зберігає резервні копії лише в локальному каталозі резервних копій: жодного NAS, FTP, WebDAV чи хмарного сховища не ввімкнено. Якщо диск вийде з ладу, резервні копії буде втрачено разом із ним.',
        'zh-cn':
            'BackItUp 只将备份保存在本地备份目录中：未启用 NAS、FTP、WebDAV 或云存储。如果磁盘损坏，备份也会随之丢失。',
    },
    lastBackupPartialTitle: {
        en: 'Backups with parts that failed',
        de: 'Sicherungen mit fehlgeschlagenen Teilen',
        ru: 'Резервные копии с неудавшимися частями',
        pt: 'Backups com partes que falharam',
        nl: 'Back-ups met mislukte onderdelen',
        fr: 'Sauvegardes avec des parties en échec',
        it: 'Backup con parti non riuscite',
        es: 'Copias de seguridad con partes fallidas',
        pl: 'Kopie zapasowe z nieudanymi częściami',
        uk: 'Резервні копії з невдалими частинами',
        'zh-cn': '部分失败的备份',
    },
    lastBackupPartial: {
        en: 'The last backup "{backup}" was made, but the part "{part}" failed: {error}',
        de: 'Die letzte Sicherung „{backup}“ wurde erstellt, aber der Teil „{part}“ ist fehlgeschlagen: {error}',
        ru: 'Последняя резервная копия «{backup}» создана, но часть «{part}» не удалась: {error}',
        pt: 'O último backup "{backup}" foi criado, mas a parte "{part}" falhou: {error}',
        nl: 'De laatste back-up "{backup}" is gemaakt, maar het onderdeel "{part}" is mislukt: {error}',
        fr: 'La dernière sauvegarde « {backup} » a été créée, mais la partie « {part} » a échoué : {error}',
        it: 'L\'ultimo backup "{backup}" è stato creato, ma la parte "{part}" non è riuscita: {error}',
        es: 'La última copia de seguridad «{backup}» se ha creado, pero la parte «{part}» ha fallado: {error}',
        pl: 'Ostatnia kopia zapasowa „{backup}” została utworzona, ale część „{part}” nie powiodła się: {error}',
        uk: 'Останню резервну копію «{backup}» створено, але частина «{part}» не вдалася: {error}',
        'zh-cn': '最近一次备份“{backup}”已创建，但其中“{part}”部分失败：{error}',
    },
};

/**
 * A text in all languages with the placeholders filled in
 *
 * @param texts the text with placeholders like `{part}`
 * @param values the values of the placeholders
 */
function fill(texts: Texts, values: Record<string, string>): Texts {
    const result = {} as Texts;
    for (const lang of LANGUAGES) {
        result[lang] = texts[lang].replace(/\{(\w+)\}/g, (match, name: string) => values[name] ?? match);
    }
    return result;
}

/**
 * Every password, token and key of the config, to hide them in the error texts
 *
 * @param value the config of a run, or a part of it
 * @param secrets the values found so far
 * @param depth how deep the walk is, against loops
 */
function collectSecrets(value: unknown, secrets: Set<string> = new Set(), depth = 0): Set<string> {
    if (value && typeof value === 'object' && depth < 6) {
        for (const [key, item] of Object.entries(value)) {
            if (typeof item === 'string') {
                if (item.length > 2 && SECRET_KEY.test(key) && !/type$/i.test(key)) {
                    secrets.add(item);
                }
            } else {
                collectSecrets(item, secrets, depth + 1);
            }
        }
    }
    return secrets;
}

/**
 * The errors of the parts of a run (`context.errors`) as short texts, without the passwords and tokens of the
 * config: they go to admin, which shows them and keeps them in a state.
 *
 * @param errors the errors of the run, by part
 * @param config the config of the run, for the secrets to hide
 */
export function partErrors(
    errors: Record<string, string | Error> | undefined,
    config: unknown,
): Record<string, string> {
    const result: Record<string, string> = {};
    if (!errors || !Object.keys(errors).length) {
        return result;
    }
    // the longest first: a secret that contains another one is hidden as a whole
    const secrets = [...collectSecrets(config)].sort((a, b) => b.length - a.length);
    for (const [part, error] of Object.entries(errors)) {
        if (error) {
            let text = String(error);
            for (const secret of secrets) {
                text = maskSecret(text, secret);
            }
            text = text.replace(/\s+/g, ' ').trim();
            result[part] = text.length > MAX_ERROR ? `${text.substring(0, MAX_ERROR - 1)}…` : text;
        }
    }
    return result;
}

/**
 * Whether a storage for the backups is switched on in the settings, besides the local directory
 *
 * @param config the settings of the instance
 */
export function hasStorage(config: HealthInput['config']): boolean {
    return !!(
        config.cifsEnabled ||
        config.ftpEnabled ||
        config.webdavEnabled ||
        config.dropboxEnabled ||
        config.onedriveEnabled ||
        config.googledriveEnabled
    );
}

/**
 * The findings of the adapter now
 *
 * @param input what the adapter knows
 */
export function healthFindings(input: HealthInput): HealthFinding[] {
    const findings: HealthFinding[] = [];
    const { config } = input;

    if (input.storage && !input.storage.ready) {
        findings.push({
            check: 'lowDiskSpace',
            severity: 'error',
            lens: 'recovery',
            title: TEXTS.lowDiskSpaceTitle,
            message: fill(TEXTS.lowDiskSpace, { free: String(Math.round(input.storage.diskFree)) }),
        });
    }

    // the cloud storages that cannot be used without a new authorization
    const refused: string[] = [];
    if (config.dropboxEnabled && input.dropboxRefused) {
        refused.push('dropbox');
    }
    // 55-onedrive reports a token that it could not get as "Onedrive Token: ..."
    if (
        config.onedriveEnabled &&
        (input.onedriveRenewFailed ||
            Object.values(input.partErrors).some(errors => errors.onedrive?.startsWith('Onedrive Token:')))
    ) {
        refused.push('onedrive');
    }
    for (const target of refused) {
        findings.push({
            check: 'cloudTokenExpired',
            severity: 'error',
            lens: 'recovery',
            subject: target,
            title: TEXTS.cloudTokenExpiredTitle,
            message: fill(TEXTS.cloudTokenExpired, { target: LABELS[target] }),
        });
    }

    // a NAS can also be mounted by the system (fstab, host of the container) instead of BackItUp
    if (!input.backupDirOnNetwork && !hasStorage(config)) {
        findings.push({
            check: 'onlyLocalCopies',
            severity: 'warning',
            lens: 'recovery',
            title: TEXTS.onlyLocalCopiesTitle,
            message: TEXTS.onlyLocalCopies,
        });
    }

    // one finding per part: a storage that failed in the backups iobroker and ccu is reported once
    const parts = new Set<string>(refused);
    for (const [backup, errors] of Object.entries(input.partErrors)) {
        for (const [part, error] of Object.entries(errors)) {
            if (!parts.has(part)) {
                parts.add(part);
                findings.push({
                    check: 'lastBackupPartial',
                    severity: 'warning',
                    lens: 'recovery',
                    subject: part,
                    title: TEXTS.lastBackupPartialTitle,
                    message: fill(TEXTS.lastBackupPartial, {
                        backup: LABELS[backup] || backup,
                        part: LABELS[part] || part,
                        error,
                    }),
                });
            }
        }
    }

    return findings.slice(0, MAX_FINDINGS);
}
