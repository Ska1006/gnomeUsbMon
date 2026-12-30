// Keep numeric locale independent of the language used for unit names.
const fixed = [0, 1, 2].map(digits => new Intl.NumberFormat(undefined, {
    minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: false,
}));
const decimal = new Intl.NumberFormat(undefined, {maximumFractionDigits: 1, useGrouping: false});
const voltage = value => value == null ? '?' : fixed[1].format(value);

export function watts(value, _) {
    return _('%sW').replace('%s', value == null ? '?' : decimal.format(Math.round(value)));
}

function signedNumber(value, formatter) {
    const magnitude = formatter.format(Math.abs(value));
    const sign = magnitude === formatter.format(0) ? '' : value > 0 ? '+' : '−';
    return sign + magnitude;
}

export function signedWatts(value, _) {
    return _('%sW').replace('%s', signedNumber(value, decimal));
}

/** Reserve three integer digits and one extra column for a battery sign. */
export function panelWatts(value, digits, signed, _) {
    const formatter = fixed[digits];
    const number = signed ? signedNumber(value, formatter) : formatter.format(value);
    const width = formatter.format(888).length + (signed ? 1 : 0);
    return _('%sW').replace('%s', number.padStart(width, '\u2007'));
}

export function volts(value, _, minimum = undefined) {
    const range = minimum === undefined ? voltage(value) : `${voltage(minimum)}–${voltage(value)}`;
    return _('%sV').replace('%s', range);
}

export function amps(value, _) {
    return _('%sA').replace('%s', value == null ? '?' : fixed[2].format(value));
}

export function milliamps(raw, _) {
    const match = raw?.match(/^(\d+)\s*mA$/);
    return match ? _('%smA').replace('%s', match[1]) : raw;
}

export function roleLabel(role, _) {
    switch (role) {
    case 'source': return _('source');
    case 'sink': return _('sink');
    case 'host': return _('host');
    case 'device': return _('device');
    default: return role ?? '?';
    }
}
