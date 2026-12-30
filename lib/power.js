import {watts, signedWatts, panelWatts} from './format.js';
// Power: negotiated PD contract (UCSI) + battery charge rate + AC.
import {readInt, readStrOpt, listDir, pathExists, SYS} from './sysfs.js';

const PSY = `${SYS}/sys/class/power_supply`;

// Cache PSY paths by type (Battery/Mains) so we don't read every entry's `type` each poll.
const _typeCache = new Map();

/** Clear the path cache; called from disable() so nothing persists across enable/disable. */
export function resetCaches() {
    _typeCache.clear();
}

async function resolveByType(type) {
    const cached = _typeCache.get(type);
    if (cached && pathExists(cached))
        return cached;
    _typeCache.delete(type);
    for (const name of listDir(PSY)) {
        const base = `${PSY}/${name}`;
        if ((await readStrOpt(`${base}/type`)) === type) {
            _typeCache.set(type, base);
            return base;
        }
    }
    return null;
}

/**
 * UCSI source-PSY per connector → live negotiated contract.
 * voltage_now/current_now change without a uevent → needs polling.
 */
export async function readUcsiSources() {
    const names = listDir(PSY, /^ucsi-source-psy-/);
    const out = [];
    for (const name of names) {
        const base = `${PSY}/${name}`;
        const [online, vNow, cNow] = await Promise.all([
            readInt(`${base}/online`),
            readInt(`${base}/voltage_now`),
            readInt(`${base}/current_now`),
        ]);
        // Name like ucsi-source-psy-USBC000:001 → connector 1 (1-based) → port0 (0-based).
        const m = name.match(/:0*(\d+)$/);
        const connector = m ? parseInt(m[1], 10) : null;
        const volts = vNow != null ? vNow / 1e6 : null;
        const amps = cNow != null ? cNow / 1e6 : null;
        out.push({
            portIndex: connector != null ? connector - 1 : null,
            online: online === 1,
            volts,
            amps,
            watts: volts != null && amps != null ? volts * amps : null,
        });
    }
    return out;
}

/** First battery: status, %, charge/discharge power (W). null if none. */
export async function readBattery() {
    const base = await resolveByType('Battery');
    if (base) {
        const [status, capacity, powerNow, vNow, cNow] = await Promise.all([
            readStrOpt(`${base}/status`),
            readInt(`${base}/capacity`),
            readInt(`${base}/power_now`),   // energy-type: µW directly
            readInt(`${base}/voltage_now`), // charge-type: compute V*A
            readInt(`${base}/current_now`),
        ]);
        let watts = null;
        if (powerNow != null)
            watts = Math.abs(powerNow) / 1e6;
        else if (vNow != null && cNow != null)
            watts = Math.abs((vNow / 1e6) * (cNow / 1e6));
        return {
            status,
            capacity,
            watts,
            charging: status === 'Charging',
            discharging: status === 'Discharging',
        };
    }
    return null;
}

/** Whether external power is present (Mains online). */
export async function acOnline() {
    const base = await resolveByType('Mains');
    if (!base)
        return false;
    return (await readInt(`${base}/online`)) === 1;
}

function batteryRate(battery) {
    if (battery?.watts == null || !(battery.charging || battery.discharging))
        return null;
    const magnitude = Math.abs(battery.watts);
    return battery.discharging ? -magnitude : magnitude;
}

/** Keep the contract and battery readings in separate panel groups. */
export function panelReadings(mode, battery, contractWatts, _ = text => text, digits = 1) {
    const pdText = mode.includes('-watts') && contractWatts != null
        ? panelWatts(contractWatts, digits, false, _) : '';
    const parts = [];
    const rate = batteryRate(battery);
    if (mode.includes('-rate') && rate != null)
        parts.push(panelWatts(rate, digits, true, _));
    if (mode.includes('-percent') && battery?.capacity != null)
        parts.push(`${String(battery.capacity).padStart(3, '\u2007')}%`);
    return {pdText, batteryText: parts.join(' ')};
}

/** Adwaita provides 10% steps and a separate charged icon at 100%. */
export function batteryIconName(battery) {
    if (battery?.capacity == null)
        return 'battery-symbolic';
    const level = Math.floor(Math.min(100, Math.max(0, battery.capacity)) / 10) * 10;
    const suffix = battery.charging ? (level === 100 ? '-charged' : '-charging') : '';
    return `battery-level-${level}${suffix}-symbolic`;
}

/** Keep the signed battery rate separate from the negotiated input limit. */
export function powerSummary(battery, ac, contractWatts, _) {
    const parts = [];
    if (battery) {
        const state = battery.discharging ? _('Discharging')
            : battery.charging ? _('Charging')
            : battery.status === 'Full' ? _('Full')
            : battery.status === 'Not charging' ? _('Not charging')
            : ac || contractWatts != null ? _('Powered') : _('Battery');
        parts.push(state);
        if (battery.capacity != null)
            parts.push(`${battery.capacity}%`);
        const rate = batteryRate(battery);
        if (rate != null)
            parts.push(signedWatts(rate, _));
    } else {
        parts.push(ac || contractWatts != null ? _('Powered') : _('No external power'));
    }
    if (contractWatts != null)
        parts.push(`PD ${watts(contractWatts, _)}`);
    return parts.join(' · ');
}
