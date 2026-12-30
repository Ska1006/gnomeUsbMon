import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GUdev from 'gi://GUdev';

import * as PrefsMod from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {panelWatts} from './lib/format.js';
import {listUsbDevices} from './lib/usb.js';

const {ExtensionPreferences} = PrefsMod;
const _ = PrefsMod.gettext ?? (s => s);

function comboRow(title, subtitle, settings, key, nicks, labels, handlers) {
    const row = new Adw.ComboRow({
        title,
        subtitle,
        model: Gtk.StringList.new(labels),
    });
    const sync = () => {
        const i = nicks.indexOf(settings.get_string(key));
        if (i >= 0 && i !== row.selected)
            row.selected = i;
    };
    sync();
    row.connect('notify::selected', () => {
        const nick = nicks[row.selected];
        if (nick && nick !== settings.get_string(key))
            settings.set_string(key, nick);
    });
    handlers.push(settings.connect(`changed::${key}`, sync));
    return row;
}

function switchRow(title, subtitle, settings, key) {
    const row = new Adw.SwitchRow({title, subtitle});
    settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

export default class GnomeUsbMonPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const handlers = [];
        // settings outlives the window; disconnect on close
        window.connect('close-request', () => {
            for (const id of handlers)
                settings.disconnect(id);
            return false;
        });
        const page = new Adw.PreferencesPage({
            title: _('General'),
            icon_name: 'preferences-system-symbolic',
        });
        window.add(page);

        const gPanel = new Adw.PreferencesGroup({title: _('Panel')});
        page.add(gPanel);
        // Keep the popup compact. The full description can wrap below the title.
        const modes = [
            ['icon-only', _('Icon only'), _('What to show in the top bar')],
            ['icon-watts', _('PD (W)')],
            ['icon-watts-percent', _('PD (W) + %')],
            ['icon-percent', _('Battery (%)')],
            ['icon-rate', _('Battery (±W)'), _('Battery power (±W)')],
            ['icon-rate-percent', _('Battery (±W) + %'), _('Battery power (±W) + %')],
            ['icon-watts-rate', _('PD + battery'), _('PD (W) + battery power (±W)')],
            ['icon-watts-rate-percent', _('PD + battery + %'), _('PD (W) + battery power (±W) + %')],
        ];
        const display = comboRow(_('Display'), null, settings, 'panel-mode',
            modes.map(([nick]) => nick), modes.map(([, label]) => label), handlers);
        const updateSubtitle = () => {
            display.subtitle = modes[display.selected]?.[2] ?? _('What to show in the top bar');
        };
        display.connect('notify::selected', updateSubtitle);
        updateSubtitle();
        gPanel.add(display);
        gPanel.add(comboRow(
            _('Wattage precision'), null, settings, 'panel-watt-digits',
            ['integer', 'one', 'two'],
            [0, 1, 2].map(digits => panelWatts(12, digits, false, _).trimStart()), handlers));
        gPanel.add(switchRow(
            _('Hide when empty'), _('Hide the indicator when there are no external devices'),
            settings, 'hide-when-idle'));

        const gUsb = new Adw.PreferencesGroup({title: _('USB list')});
        page.add(gUsb);
        gUsb.add(comboRow(
            _('Show list'), null,
            settings, 'usb-list-mode',
            ['basic', 'off'],
            [_('Basic'), _('Off')], handlers));
        gUsb.add(comboRow(
            _('Scope'), _('External (removable) only, or all devices'),
            settings, 'usb-list-scope',
            ['external', 'all'],
            [_('External only'), _('All')], handlers));

        const gNotify = new Adw.PreferencesGroup({title: _('Notifications')});
        page.add(gNotify);
        gNotify.add(switchRow(_('Charger'), _('PD charger plug/unplug'),
            settings, 'notify-charger'));
        gNotify.add(switchRow(_('USB devices'), _('Other USB devices plug/unplug'),
            settings, 'notify-usb'));

        const gFeat = new Adw.PreferencesGroup({title: _('Advanced')});
        page.add(gFeat);
        gFeat.add(switchRow(_('PDO profiles'), _('Submenu with charger power profiles'),
            settings, 'show-pdo-list'));

        this._fillIgnoreGroup(page, settings, window);
    }

    _fillIgnoreGroup(page, settings, window) {
        const group = new Adw.PreferencesGroup({
            title: _('Ignore for auto-hide'),
            description: _('External devices that should NOT show the indicator'),
        });
        page.add(group);

        const client = new GUdev.Client({subsystems: ['usb']});
        let rows = [];
        let pending = 0;
        const refresh = () => {
            for (const row of rows)
                group.remove(row);
            rows = [];
            // A single switch controls every device sharing the same VID:PID.
            const devices = new Map(listUsbDevices(client, _)
                .filter(d => d.external).map(d => [d.vidpid, d]));
            if (!devices.size)
                rows.push(new Adw.ActionRow({title: _('No external devices')}));
            for (const [id, d] of devices) {
                const row = new Adw.SwitchRow({
                    title: d.title,
                    use_markup: false,
                    subtitle: `${id} · ${d.className} · ${d.speed}`,
                    active: settings.get_strv('hide-ignore-list').includes(id),
                });
                row.connect('notify::active', () => {
                    const ignored = new Set(settings.get_strv('hide-ignore-list'));
                    if (row.active)
                        ignored.add(id);
                    else
                        ignored.delete(id);
                    settings.set_strv('hide-ignore-list', [...ignored]);
                });
                rows.push(row);
            }
            for (const row of rows)
                group.add(row);
        };
        const handler = client.connect('uevent', () => {
            if (!pending) {
                pending = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 200, () => {
                    pending = 0;
                    refresh();
                    return GLib.SOURCE_REMOVE;
                });
            }
        });
        window.connect('close-request', () => {
            client.disconnect(handler);
            if (pending)
                GLib.Source.remove(pending);
            return false;
        });
        refresh();
    }
}
