import type { BuiltInFormat, FormatName } from '../formats';
import { fullFormats, LABEL, LOCAL_PART, SCHEME, whole } from '../formats';

const { raw } = String;

const DATE = raw`\d{4}-[01]\d-[0-3]\d`;
const TIME = raw`(?:[0-2]\d:[0-5]\d:[0-5]\d|23:59:60)(?:\.\d+)?(?:z|[+-]\d\d(?::?\d\d)?)`;

const label = whole(LABEL);
const emailShape = whole(raw`${LOCAL_PART}@[a-z\d.-]+`);

/** The "fast" mode of ajv-formats, which checks the shape of a few formats and not their ranges. */
export const fastFormats: Record<FormatName, BuiltInFormat> = {
    ...fullFormats,
    date: { ...fullFormats.date, validate: whole(DATE) },
    time: { ...fullFormats.time, validate: whole(TIME) },
    'date-time': { ...fullFormats['date-time'], validate: whole(`${DATE}t${TIME}`) },
    'iso-time': { ...fullFormats['iso-time'], validate: whole(`${TIME}?`) },
    'iso-date-time': { ...fullFormats['iso-date-time'], validate: whole(raw`${DATE}[t\s]${TIME}?`) },
    uri: whole(raw`${SCHEME}\S*`),
    'uri-reference': whole(raw`(?!\\)[^\s#]*(?:#[^\s\\]*)?`),
    email: text =>
        emailShape(text) &&
        text
            .slice(text.indexOf('@') + 1)
            .split('.')
            .every(part => label(part))
};
