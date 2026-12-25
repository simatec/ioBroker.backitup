import type { BackItUpLogger } from './types';

/**
 * What js-controller writes with `console.warn` while it creates a valid backup: it found optional
 * `*.json` files of adapters or users that cannot be parsed. Node sends warnings to stderr too, so
 * only the text tells them from real errors.
 */
const HARMLESS_WARNINGS = [
    // js-controller 8
    /^host\.\S+ \d+ optional file\(s\) are not valid JSON, the backup is still valid:/,
    // js-controller up to 7
    /^host\.\S+ One or more optional files are corrupted:/,
    // the hint that follows either of them
    /^host\.\S+ Please ensure that self-created JSON files are valid/,
];

/**
 * Logs the stderr of `iobroker backup`: the known harmless warnings as `warn`, all the rest as `error`.
 *
 * The output arrives in arbitrary chunks, so a line is only judged once it is complete.
 *
 * @param log the logger of the step
 */
export function createStderrLogger(log: Pick<BackItUpLogger, 'warn' | 'error'>): {
    /** takes the next chunk of the output */
    write: (chunk: string) => void;
    /** logs a last line that did not end with a line break */
    end: () => void;
} {
    let rest = '';

    const logLines = (lines: string[]): void => {
        // Neighbouring error lines stay one message, e.g. a stack trace.
        let errors: string[] = [];
        const flushErrors = (): void => {
            if (errors.some(line => line.trim())) {
                log.error(errors.join('\n'));
            }
            errors = [];
        };

        for (const line of lines) {
            if (HARMLESS_WARNINGS.some(warning => warning.test(line))) {
                flushErrors();
                log.warn(line.trimEnd());
            } else {
                errors.push(line);
            }
        }
        flushErrors();
    };

    return {
        write: chunk => {
            const lines = (rest + chunk).split('\n');
            rest = lines.pop()!;
            logLines(lines);
        },
        end: () => {
            logLines([rest]);
            rest = '';
        },
    };
}
