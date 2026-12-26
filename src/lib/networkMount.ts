/**
 * Finds out whether the backups are on a network share that the system mounted, not BackItUp itself: by fstab, by
 * the host of a container (bind mount in LXC, volume in Docker), or as the target of a symbolic link.
 *
 * Only the mount table of the kernel and the symbolic links in front of the share are read. The share itself is never
 * accessed, so the answer comes at once even if the NAS is switched off and every access to it would hang.
 */
import { readFile, readlink } from 'node:fs/promises';
import { posix } from 'node:path';

/** One line of the mount table */
export interface Mount {
    id: string;
    /** The mount that this one is mounted on */
    parent: string;
    /** The number of the device: the same for all mounts (e.g. bind mounts) of one file system */
    device: string;
    path: string;
    type: string;
}

type ReadLink = (path: string) => Promise<string | null>;

/** File systems whose data is on another device. Unknown ones count as local: a warning too many is the safe side */
const NETWORK_FILE_SYSTEMS = new Set([
    'cifs',
    'smb3',
    'nfs',
    'nfs4',
    'ceph',
    'fuse.ceph-fuse',
    'fuse.glusterfs',
    'fuse.rclone',
    'fuse.s3fs',
    'fuse.sshfs',
]);

/** As many symbolic links as Linux follows in one path, against loops */
const MAX_LINKS = 40;

/** Admin waits 10 s for the answer. This is only reached if a file system hangs that is not known to do so */
const TIMEOUT_MS = 1500;

/**
 * An access to such a file system can hang: if the server does not respond, or because autofs mounts it first
 *
 * @param type the file system type
 */
function mayHang(type: string): boolean {
    return NETWORK_FILE_SYSTEMS.has(type) || type === 'autofs' || type.startsWith('fuse');
}

/**
 * The mounts of the system
 *
 * @param mountInfo the content of /proc/self/mountinfo, see `man 5 proc_pid_mountinfo`
 */
export function parseMountInfo(mountInfo: string): Mount[] {
    const mounts: Mount[] = [];
    for (const line of mountInfo.split('\n')) {
        // 36 35 98:0 /root /mount/point rw,noatime master:1 - ext3 /dev/root rw
        // the number of fields before " - " varies
        const separator = line.indexOf(' - ');
        const [id, parent, device, , mountPoint] = line.split(' ');
        if (separator !== -1 && mountPoint) {
            // space, tab, newline and backslash are written as octal numbers, e.g. "\040"
            const path = mountPoint.replace(/\\([0-7]{3})/g, (_match, octal: string) =>
                String.fromCharCode(parseInt(octal, 8)),
            );
            mounts.push({ id, parent, device, path, type: line.substring(separator + 3).split(' ')[0] });
        }
    }
    return mounts;
}

/**
 * Finds the mount that a directory lies on, null if that is not possible. Walks down the path like the kernel does,
 * but looks for symbolic links only where the access cannot hang
 *
 * @param dir absolute path of the directory
 * @param mounts the mounts of the system, see {@link parseMountInfo}
 * @param readLink gives the target of a symbolic link, null if the path is none
 */
export async function findMount(dir: string, mounts: Mount[], readLink: ReadLink): Promise<Mount | null> {
    // What is mounted on this directory of this mount. Looking for the parent leaves out the mounts that are hidden
    // by a later one, on the same directory or above it
    const enter = (path: string, on: Mount): Mount => {
        const seen = new Set<Mount>();
        let mount: Mount | undefined = on;
        while (mount && !seen.has(mount)) {
            seen.add(mount);
            on = mount;
            mount = mounts.find(m => m.path === path && m.parent === on.id && m !== on);
        }
        return on;
    };

    // the parent of the root is not in the table, or it is the root itself
    const bottom = mounts.find(m => m.path === '/' && (m.parent === m.id || !mounts.some(p => p.id === m.parent)));
    if (!bottom) {
        return null;
    }
    const root = { path: '/', mount: enter('/', bottom) };
    /** The directories from the root to the current one, without symbolic links */
    let current = [root];
    const rest = dir.split('/');
    let links = 0;

    while (rest.length) {
        const name = rest.shift();
        if (!name || name === '.') {
            continue;
        }
        if (name === '..') {
            if (current.length > 1) {
                current.pop();
            }
            continue;
        }
        const { path: parentPath, mount: parentMount } = current[current.length - 1];
        const path = posix.join(parentPath, name);
        const mount = enter(path, parentMount);
        // a mount point is a directory, never a link: it is not touched
        const target = mount !== parentMount || mayHang(mount.type) ? null : await readLink(path);
        if (target === null) {
            current.push({ path, mount });
        } else {
            if (++links > MAX_LINKS) {
                return null;
            }
            rest.unshift(...target.split('/'));
            if (target.startsWith('/')) {
                current = [root];
            }
        }
    }
    return current[current.length - 1].mount;
}

/**
 * Whether the backups are on a network share, and the installation is not on the same one: if it were, both would be
 * lost together
 *
 * @param backupDir absolute path of the backup directory
 * @param dataDir absolute path of the data directory of ioBroker
 * @param mounts the mounts of the system, see {@link parseMountInfo}
 * @param readLink gives the target of a symbolic link, null if the path is none
 */
export async function isOnSeparateShare(
    backupDir: string,
    dataDir: string,
    mounts: Mount[],
    readLink: ReadLink,
): Promise<boolean> {
    const backups = await findMount(backupDir, mounts, readLink);
    if (!backups || !NETWORK_FILE_SYSTEMS.has(backups.type)) {
        return false;
    }
    const data = await findMount(dataDir, mounts, readLink);
    return !!data && data.device !== backups.device;
}

/**
 * The result of the check, false if it takes too long
 *
 * @param check the running check
 * @param timeout time limit in ms
 */
export async function withTimeout(check: Promise<boolean>, timeout: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    try {
        return await Promise.race([
            check,
            new Promise<boolean>(resolve => {
                timer = setTimeout(() => resolve(false), timeout);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

/** The check that is running. A hanging one blocks a thread of Node.js, so no second one is started beside it */
let running: Promise<boolean> | null = null;

/**
 * Whether the system mounted a network share for the backups, see {@link isOnSeparateShare}. False if that cannot be
 * found out in time, and always on systems other than Linux
 *
 * @param backupDir absolute path of the backup directory
 * @param dataDir absolute path of the data directory of ioBroker
 */
export async function hasNetworkBackupDir(backupDir: string, dataDir: string): Promise<boolean> {
    if (process.platform !== 'linux') {
        return false;
    }
    running ??= readFile('/proc/self/mountinfo', 'utf8')
        .then(mountInfo =>
            isOnSeparateShare(backupDir, dataDir, parseMountInfo(mountInfo), path => readlink(path).catch(() => null)),
        )
        .catch(() => false)
        .finally(() => {
            running = null;
        });
    return withTimeout(running, TIMEOUT_MS);
}
