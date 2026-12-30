// Unit tests with in-memory GSettings (no sysfs/GUdev). Run: make test
import System from 'system';
import Gio from 'gi://Gio';
import {panelReadings, batteryIconName, powerSummary} from '../lib/power.js';

import {parseRole, pdoMaxWatts, activePdoIndex} from '../lib/pd.js';
import {usbIconName, isIgnored} from '../lib/usb.js';

let failures = 0;
function eq(got, want, msg) {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    print(`  ${ok ? 'ok  ' : 'FAIL'} ${msg}${ok ? '' : ` (got ${JSON.stringify(got)}, want ${JSON.stringify(want)})`}`);
    if (!ok)
        failures++;
}

// parseRole
eq(parseRole('source [sink]').active, 'sink', 'parseRole active=sink');
eq(parseRole('[host] device').active, 'host', 'parseRole active=host');
eq(parseRole('').active, null, 'parseRole empty→null');

// pdoMaxWatts
eq(pdoMaxWatts([{watts: 15}, {watts: 65}, {watts: null}]), 65, 'pdoMaxWatts=65');
eq(pdoMaxWatts([]), 0, 'pdoMaxWatts empty=0');

// activePdoIndex
const pdos = [
    {type: 'fixed_supply', volts: 5},
    {type: 'fixed_supply', volts: 9},
    {type: 'fixed_supply', volts: 20},
    {type: 'programmable_supply', vmin: 3.3, vmax: 21},
];
eq(activePdoIndex(pdos, 20), 2, 'active 20V → fixed idx 2');
eq(activePdoIndex(pdos, 11), 3, 'active 11V → PPS idx 3');
eq(activePdoIndex(pdos, null), -1, 'active null → -1');
eq(activePdoIndex([{type: 'fixed_supply', volts: 5}], 20), -1, 'no match → -1');

// usbIconName
eq(usbIconName(0x08), 'drive-harddisk-usb-symbolic', 'icon storage');
eq(usbIconName(0x03), 'input-keyboard-symbolic', 'icon HID');
eq(usbIconName(0xff), 'media-removable-symbolic', 'icon default');

// isIgnored
eq(isIgnored({vidpid: '1234:5678', classHex: 0x03}, ['1234:5678']), true, 'ignore by vid:pid');
eq(isIgnored({vidpid: '1234:5678', classHex: 0x03}, ['class:03']), true, 'ignore by class');
eq(isIgnored({vidpid: '1234:5678', classHex: 0x03}, []), false, 'not ignored (empty)');
eq(isIgnored({vidpid: '1234:5678', classHex: 0x03}, ['9999:0000']), false, 'not ignored (other)');

const battery = {charging: true, capacity: 92, watts: 42};
const modes = {
    'icon-only': {pdText: '', batteryText: ''},
    'icon-watts': {pdText: '\u200745.0W', batteryText: ''},
    'icon-watts-percent': {pdText: '\u200745.0W', batteryText: '\u200792%'},
    'icon-percent': {pdText: '', batteryText: '\u200792%'},
    'icon-rate': {pdText: '', batteryText: '\u2007+42.0W'},
    'icon-rate-percent': {pdText: '', batteryText: '\u2007+42.0W \u200792%'},
    'icon-watts-rate': {pdText: '\u200745.0W', batteryText: '\u2007+42.0W'},
    'icon-watts-rate-percent': {pdText: '\u200745.0W', batteryText: '\u2007+42.0W \u200792%'},
};
const schema = Gio.SettingsSchemaSource.new_from_directory('schemas', null, false)
    .lookup('org.gnome.shell.extensions.gnome-usb-mon', false);
const settings = new Gio.Settings({settings_schema: schema, backend: Gio.memory_settings_backend_new()});
for (const [mode, expected] of Object.entries(modes)) {
    settings.set_string('panel-mode', mode);
    eq(panelReadings(settings.get_string('panel-mode'), battery, 45), expected, mode);
}
eq(panelReadings('icon-rate-percent', {discharging: true, watts: 8.27, capacity: 0}, null),
    {pdText: '', batteryText: '\u2007\u2007−8.3W \u2007\u20070%'}, 'discharging on battery');
eq(panelReadings('icon-watts-rate-percent', null, null), {pdText: '', batteryText: ''}, 'no readings');
eq(panelReadings('icon-watts-rate-percent', {capacity: 100, watts: 5}, null),
    {pdText: '', batteryText: '100%'}, 'idle battery');
eq(settings.get_enum('panel-watt-digits'), 1, 'default wattage precision');
for (const digits of [0, 1, 2]) {
    settings.set_enum('panel-watt-digits', digits);
    const widths = new Set();
    for (const value of [-100, -99.9, -10, -9.99, -0.001, 0, 0.001, 9.9, 10, 100]) {
        const reading = {discharging: value < 0, charging: value >= 0, watts: value};
        const {pdText, batteryText} = panelReadings('icon-watts-rate', reading,
            Math.abs(value), undefined, settings.get_enum('panel-watt-digits'));
        widths.add([pdText.length, batteryText.length].join('/'));
        const sign = Math.abs(value) < 0.005 ? '' : value < 0 ? '−' : '+';
        eq(batteryText.trim(), sign + Math.abs(value).toFixed(digits) + 'W', `rate ${value} digits=${digits}`);
    }
    eq(widths.size, 1, `stable widths digits=${digits}`);
}
eq(batteryIconName(battery), 'battery-level-90-charging-symbolic', 'charging icon');
eq(batteryIconName({capacity: 100, charging: true}), 'battery-level-100-charged-symbolic', 'full icon');
eq(batteryIconName({capacity: 42}), 'battery-level-40-symbolic', 'discharge icon');
eq(batteryIconName({}), 'battery-symbolic', 'unknown capacity');
const identity = text => text;
eq(powerSummary(null, true, null, identity), 'Powered', 'AC without battery');
eq(powerSummary(null, false, null, identity), 'No external power', 'no AC or battery');
eq(powerSummary(battery, true, 45, identity), 'Charging · 92% · +42W · PD 45W', 'battery vs PD');

print(failures ? `\n${failures} FAILURE(S)` : '\nALL PASS');
if (failures)
    System.exit(1);
