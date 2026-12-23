/**
 * Finds out whether a directory lies on a network share that the system mounted, not BackItUp itself: by fstab, by
 * the host of a container (bind mount in LXC, volume in Docker), or as the target of a symbolic link.
 *
 * Only the mount table of the kernel and the symbolic links in front of the share are read. The share itself is never
 * accessed, so the answer comes at once even if the NAS is switched off and every access to it would hang.
 */
import { readFile, readlink } from 'node:fs/promises';
import { posix } from 'node:path';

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

/**
 * The file system type of every mount point
 *
 * @param mountInfo the content of /proc/self/mountinfo, see `man 5 proc_pid_mountinfo`
 */
export function parseMountInfo(mountInfo: string): Map<string, string> {
    const mounts = new Map<string, string>();
    for (const line of mountInfo.split('\n')) {
        // 36 35 98:0 /root /mount/point rw,noatime master:1 - ext3 /dev/root rw
        // the number of fields before " - " varies
        const separator = line.indexOf(' - ');
        const mountPoint = line.split(' ')[4];
        if (separator !== -1 && mountPoint) {
            // space, tab, newline and backslash are written as octal numbers, e.g. "\040"
            const path = mountPoint.replace(/\\([0-7]{3})/g, (_match, octal: string) =>
                String.fromCharCode(parseInt(octal, 8)),
            );
            // of several mounts on the same directory, the last one is visible
            mounts.set(path, line.substring(separator + 3).split(' ')[0]);
        }
    }
    return mounts;
}

/**
 * Walks down the path to the first network share, gives its mount point or null
 *
 * @param dir absolute path of the directory
 * @param mounts the file system types by mount point, see {@link parseMountInfo}
 * @param readLink gives the target of a symbolic link, null if the path is none
 */
export async function findNetworkMount(
    dir: string,
    mounts: Map<string, string>,
    readLink: (path: string) => Promise<string | null>,
): Promise<string | null> {
    let rest = posix.resolve('/', dir).split('/').filter(Boolean);
    let current = '/';
    let links = 0;

    while (true) {
        if (NETWORK_FILE_SYSTEMS.has(mounts.get(current) ?? '')) {
            // the rest of the path is only compared with the mount table: a local disk may be mounted below the share
            let mountPoint = current;
            for (const name of rest) {
                current = posix.join(current, name);
                mountPoint = mounts.has(current) ? current : mountPoint;
            }
            return NETWORK_FILE_SYSTEMS.has(mounts.get(mountPoint) ?? '') ? mountPoint : null;
        }
        const next = rest.shift();
        if (next === undefined) {
            return null;
        }
        const path = posix.join(current, next);
        // a mount point is a directory, never a link: it is not touched
        const target = mounts.has(path) ? null : await readLink(path);
        if (target === null) {
            current = path;
        } else {
            if (++links > MAX_LINKS) {
                return null;
            }
            rest = [...posix.resolve(current, target).split('/').filter(Boolean), ...rest];
            current = '/';
        }
    }
}

/**
 * Whether the directory lies on a mounted network share. False if that cannot be found out, and always on systems
 * other than Linux
 *
 * @param dir absolute path of the directory
 */
export async function isOnNetworkMount(dir: string): Promise<boolean> {
    if (process.platform !== 'linux') {
        return false;
    }
    try {
        const mounts = parseMountInfo(await readFile('/proc/self/mountinfo', 'utf8'));
        const mountPoint = await findNetworkMount(dir, mounts, path => readlink(path).catch(() => null));
        return mountPoint !== null;
    } catch {
        return false;
    }
}
