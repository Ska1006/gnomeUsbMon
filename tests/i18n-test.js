// Run with make check-i18n under ru_RU.UTF-8.
import GLib from 'gi://GLib';
import Gettext from 'gettext';
import {amps, milliamps, roleLabel, volts, watts} from '../lib/format.js';
import {panelReadings, powerSummary} from '../lib/power.js';

const domain = 'gnome-usb-mon';
Gettext.bindtextdomain(domain, `${GLib.get_current_dir()}/locale`);
const _ = text => Gettext.dgettext(domain, text);

function check(value, expected) {
    if (value !== expected)
        throw new Error(`Expected "${expected}", got "${value}"`);
}

const battery = {discharging: true, watts: 12.5, capacity: 61};
check(_('PD (W) + battery power (±W) + %'), 'PD (Вт) + мощность батареи (±Вт) + %');
check(roleLabel('sink', _), 'потребитель');
check(roleLabel('host', _), 'хост');
check(volts(20, _), `20,0 В`);
check(volts(21, _, 3.3), `3,3–21,0 В`);
check(amps(3, _), `3,00 А`);
check(milliamps('500mA', _), '500 мА');
check(watts(45, _), '45 Вт');
const panel = panelReadings('icon-watts-rate-percent', battery, 45, _);
check(panel.pdText, '\u200745,0 Вт');
check(panel.batteryText, '\u2007−12,5 Вт \u200761%');
check(panelReadings('icon-rate', battery, null, _, 2).batteryText.trim(), '−12,50 Вт');
check(powerSummary(battery, false, null, _), `Разряд · 61% · −12,5 Вт`);
print('  ok   Russian translations and units');
