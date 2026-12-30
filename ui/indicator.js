import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {watts, volts, amps, milliamps, roleLabel} from '../lib/format.js';
import {readAllPorts, readPartnerPdos, pdoMaxWatts, activePdoIndex} from '../lib/pd.js';
import {readUcsiSources, readBattery, acOnline, resetCaches, panelReadings, batteryIconName, powerSummary} from '../lib/power.js';
import {listUsbDevices, isIgnored, usbIconName} from '../lib/usb.js';
import {UdevMonitor} from '../lib/udev.js';
import {Notifier} from '../lib/notifier.js';

import * as ExtMod from 'resource:///org/gnome/shell/extensions/extension.js';
const _ = ExtMod.gettext ?? (s => s);

// Poll live readings only while visible.
const POLL_SECONDS = 2;

export const Indicator = GObject.registerClass(
class UsbPdIndicator extends PanelMenu.Button {
    _init(extension) {
        super._init(0.5, 'USB & PD Monitor');
        this._extension = extension;
        this._settings = extension.getSettings();
        this._chargerActive = false;
        this._timerId = 0;
        this._coalesceId = 0;
        this._refreshBusy = false;
        this._destroyed = false;
        this._fullRefreshNeeded = false;
        this._snapshot = null;
        this._usbSig = null;
        this._portSig = null;
        this._portRows = [];
        this._prevCharger = null; // Map portIndex → label
        this._prevUsb = null;     // Map name → dev

        this._notifier = new Notifier();

        this._lightningIcon = new Gio.FileIcon({
            file: extension.dir.resolve_relative_path('ui/lightning-symbolic.svg'),
        });
        const panel = new St.BoxLayout({style_class: 'umon-panel'});
        this._sourceGroup = this._createPanelGroup(panel, 'media-removable-symbolic');
        this._batteryGroup = this._createPanelGroup(panel, 'battery-symbolic');
        this._batteryGroup.box.visible = false;
        this.add_child(panel);

        this._header = new PopupMenu.PopupImageMenuItem('USB & PD Monitor',
            'media-removable-symbolic', {reactive: false});
        this._header.add_style_class_name('umon-header');
        this.menu.addMenuItem(this._header);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._portSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._portSection);

        this._usbSep = new PopupMenu.PopupSeparatorMenuItem();
        this.menu.addMenuItem(this._usbSep);
        this._usbTitle = new PopupMenu.PopupMenuItem(_('USB devices'), {reactive: false});
        this._usbTitle.add_style_class_name('umon-section-title');
        this.menu.addMenuItem(this._usbTitle);
        this._usbSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._usbSection);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const settingsItem = new PopupMenu.PopupMenuItem(_('Settings'));
        settingsItem.connectObject('activate', () => this._extension.openPreferences(), this);
        this.menu.addMenuItem(settingsItem);

        this.menu.connectObject('open-state-changed', (_m, open) => {
            if (open)
                this.refresh();
            else
                this._ensurePolling();
        }, this);

        this._udev = new UdevMonitor();
        this._udev.connectObject('changed', (_monitor, action, subsystem) => {
            this._scheduleRefresh(subsystem !== 'power_supply' || action !== 'change');
        }, this);

        this._settings.connectObject('changed', () => {
            if (this._timerId) {
                GLib.Source.remove(this._timerId);
                this._timerId = 0;
            }
            this._usbSig = null;
            this._portSig = null;
            this._render();
            this._ensurePolling();
        }, this);

        this.refresh();
    }

    _createPanelGroup(panel, iconName) {
        const box = new St.BoxLayout({style_class: 'panel-status-indicators-box'});
        const icon = new St.Icon({icon_name: iconName, style_class: 'system-status-icon'});
        const label = new St.Label({
            style_class: 'umon-reading',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        box.add_child(icon);
        box.add_child(label);
        panel.add_child(box);
        return {box, icon, label};
    }

    _scheduleRefresh(full) {
        this._fullRefreshNeeded ||= full;
        if (this._coalesceId || this._destroyed)
            return;
        this._coalesceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 200, () => {
            this._coalesceId = 0;
            this.refresh(this._fullRefreshNeeded);
            return GLib.SOURCE_REMOVE;
        });
    }

    async refresh(full = true, panelOnly = false) {
        if (this._destroyed)
            return;
        if (this._refreshBusy) {
            this._scheduleRefresh(full);
            return;
        }
        this._refreshBusy = true;
        full ||= !this._snapshot;
        if (full)
            this._fullRefreshNeeded = false;
        try {
            const mode = this._settings.get_string('panel-mode');
            const minimal = panelOnly && !full;
            const [sources, battery, ac] = await Promise.all([
                minimal && !mode.includes('-watts') ? this._snapshot.sources : readUcsiSources(),
                minimal && !mode.includes('-rate') && !mode.includes('-percent')
                    ? this._snapshot.battery : readBattery(),
                minimal ? this._snapshot.ac : acOnline(),
            ]);
            if (this._destroyed)
                return;

            // Some controllers signal a new contract only through power_supply.
            if (!full) {
                const onlinePorts = list => list.filter(s => s.online).map(s => s.portIndex).join(',');
                full = onlinePorts(sources) !== onlinePorts(this._snapshot.sources);
            }
            if (full) {
                const ports = await readAllPorts();
                if (this._destroyed)
                    return;
                const pdoMap = {};
                await Promise.all(ports.filter(p => p.partner).map(async p => {
                    pdoMap[p.name] = await readPartnerPdos(p.name, _);
                }));
                if (this._destroyed)
                    return;
                const usbAll = listUsbDevices(this._udev.client, _);
                this._snapshot = {ports, pdoMap, usbAll, sources, battery, ac};
            } else {
                Object.assign(this._snapshot, {sources, battery, ac});
            }
            this._render(full);
            this._ensurePolling();
        } catch (e) {
            console.error(`gnome-usb-mon: refresh failed: ${e}`);
        } finally {
            this._refreshBusy = false;
        }
    }

    _render(full = true) {
        if (!this._snapshot)
            return;
        const {ports, pdoMap, usbAll, sources, battery, ac} = this._snapshot;

        const onlineSources = sources.filter(s => s.online);
        const chargerWatts = onlineSources.length && onlineSources.every(s => s.watts != null)
            ? onlineSources.reduce((a, s) => a + s.watts, 0) : null;
        this._chargerActive = onlineSources.length > 0;
        const hasPartner = ports.some(p => p.partner);

        const ignore = this._settings.get_strv('hide-ignore-list');
        const externalUsb = usbAll.filter(d => d.external && !isIgnored(d, ignore));

        this._diffNotify(onlineSources, pdoMap, usbAll);

        const deviceConnected = externalUsb.length > 0 || hasPartner;
        let iconName;
        if (this._chargerActive || battery?.charging)
            iconName = 'battery-full-charging-symbolic';
        else if (deviceConnected)
            iconName = 'drive-harddisk-usb-symbolic';
        else if (ac)
            iconName = 'ac-adapter-symbolic';              // external power, no PD contract
        else
            iconName = 'media-removable-symbolic';
        if (this._header.setIcon)
            this._header.setIcon(iconName);

        const mode = this._settings.get_string('panel-mode');
        const digits = this._settings.get_enum('panel-watt-digits');
        const {pdText, batteryText} = panelReadings(mode, battery, chargerWatts, _, digits);
        const source = this._sourceGroup;
        source.box.visible = !!pdText || !batteryText;
        if (pdText)
            source.icon.gicon = this._lightningIcon;
        else
            source.icon.icon_name = iconName;
        source.label.text = pdText;
        source.label.visible = !!pdText;

        const batteryGroup = this._batteryGroup;
        batteryGroup.box.visible = !!batteryText;
        batteryGroup.icon.icon_name = batteryIconName(battery);
        batteryGroup.label.text = batteryText;
        batteryGroup.label.visible = !!batteryText;

        const hasExternal = this._chargerActive || hasPartner || externalUsb.length > 0;
        const hide = this._settings.get_boolean('hide-when-idle') && !hasExternal;
        this.container.visible = !hide;

        this._header.label.text = powerSummary(battery, ac || this._chargerActive, chargerWatts, _);
        if (full || this.menu.isOpen)
            this._renderPorts(ports, pdoMap, sources);
        if (full)
            this._renderUsb(usbAll);
    }

    _portTitle(p, src) {
        const pr = roleLabel(p.powerRole.active, _);
        const dr = roleLabel(p.dataRole.active, _);
        let t = `USB-C ${p.name}  [${pr}/${dr}]`;
        if (src && src.volts != null && src.amps != null)
            t += `  ${volts(src.volts, _)} · ${amps(src.amps, _)} · ${watts(src.watts, _)}`;
        else
            t += p.partner ? `  ${_('connected')}` : `  ${_('idle')}`;
        return t;
    }

    _renderPorts(ports, pdoMap, sources) {
        const showPdo = this._settings.get_boolean('show-pdo-list');

        // structural signature (no live watts): while unchanged, only update the
        // label watts instead of rebuilding — rebuilding collapses an open submenu
        const sig = JSON.stringify(ports.map(p => {
            const idx = parseInt(p.name.replace('port', ''), 10);
            const online = sources.some(s => s.portIndex === idx && s.online);
            const pdos = pdoMap[p.name] ?? [];
            const pdoLabels = showPdo && p.partner && pdos.length ? pdos.map(x => x.label) : 0;
            return [p.name, p.powerRole.active, p.dataRole.active, p.partner, online, pdoLabels];
        }));
        if (sig === this._portSig) {
            this._updatePortLabels(ports, pdoMap, sources);
            return;
        }
        this._portSig = sig;

        this._portSection.removeAll();
        this._portRows = [];
        for (const p of ports) {
            const idx = parseInt(p.name.replace('port', ''), 10);
            const src = sources.find(s => s.portIndex === idx && s.online);
            const title = this._portTitle(p, src);
            const pdos = pdoMap[p.name] ?? [];
            const icon = this._portIcon(p, src);

            const pdoItems = [];
            let item;
            if (showPdo && p.partner && pdos.length) {
                item = new PopupMenu.PopupSubMenuMenuItem(title, true);
                item.icon.icon_name = icon;
                const maxWatts = pdoMaxWatts(pdos.filter(pdo => pdo.type === 'fixed_supply'));
                if (maxWatts > 0) {
                    const maximum = `${_('Max fixed PDO')}: ${watts(maxWatts, _)}`;
                    item.menu.addMenuItem(new PopupMenu.PopupMenuItem(maximum, {reactive: false}));
                }
                for (const pdo of pdos) {
                    const entry = new PopupMenu.PopupMenuItem(pdo.label, {reactive: false});
                    item.menu.addMenuItem(entry);
                    pdoItems.push(entry);
                }
            } else {
                item = new PopupMenu.PopupImageMenuItem(title, icon, {reactive: false});
            }
            this._portSection.addMenuItem(item);
            const row = {item, portName: p.name, idx, pdoItems};
            this._portRows.push(row);
            this._updateActivePdo(row, pdos, src);
        }
    }

    _updateActivePdo(row, pdos, src) {
        if (!row.pdoItems.length)
            return;
        const active = activePdoIndex(pdos, src?.volts);
        if (row.active === active)
            return;
        row.active = active;
        row.pdoItems.forEach((entry, i) => {
            entry.label.text = pdos[i].label + (i === active ? `  ← ${_('active')}` : '');
        });
    }

    _updatePortLabels(ports, pdoMap, sources) {
        for (const row of this._portRows) {
            const p = ports.find(pp => pp.name === row.portName);
            if (!p)
                continue;
            const src = sources.find(s => s.portIndex === row.idx && s.online);
            row.item.label.text = this._portTitle(p, src);
            this._updateActivePdo(row, pdoMap[p.name], src);
        }
    }

    _renderUsb(usbAll) {
        const listMode = this._settings.get_string('usb-list-mode');
        if (listMode === 'off') {
            this._usbSep.visible = false;
            this._usbTitle.visible = false;
            this._usbSection.removeAll();
            this._usbSig = null;
            return;
        }
        this._usbSep.visible = true;
        this._usbTitle.visible = true;

        const scope = this._settings.get_string('usb-list-scope');
        const shown = scope === 'all' ? usbAll : usbAll.filter(d => d.external);
        this._usbTitle.label.text = `${_('USB devices')} (${shown.length})`;

        const sig = JSON.stringify(shown);
        if (sig === this._usbSig)
            return;
        this._usbSig = sig;

        this._usbSection.removeAll();
        if (!shown.length) {
            const empty = scope === 'external' ? _('no external devices') : _('no devices');
            this._usbSection.addMenuItem(new PopupMenu.PopupMenuItem(empty, {reactive: false}));
            return;
        }
        for (const dev of shown)
            this._usbSection.addMenuItem(this._buildUsbItem(dev));
    }

    _portIcon(p, src) {
        if (src)
            return 'battery-full-charging-symbolic';
        if (p.partner)
            return 'drive-harddisk-usb-symbolic';
        return 'media-removable-symbolic';
    }

    _buildUsbItem(dev) {
        const item = new PopupMenu.PopupSubMenuMenuItem(`${dev.title}   ${dev.speed}`, true);
        item.icon.icon_name = usbIconName(dev.classHex);
        const add = (k, v, copy = false) => {
            if (v == null || v === '')
                return;
            const entry = new PopupMenu.PopupMenuItem(`${k}: ${v}`, {reactive: copy});
            if (copy) {
                entry.add_child(new St.Icon({icon_name: 'edit-copy-symbolic', style_class: 'popup-menu-icon'}));
                entry.connect('activate', () => St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, v));
            }
            item.menu.addMenuItem(entry);
        };
        add('VID:PID', dev.vidpid, true);
        add(_('Class'), dev.className);
        add(_('Speed'), dev.speed);
        add(_('Max current'), milliamps(dev.maxPower, _));
        add(_('Driver'), dev.driver);
        add(_('Serial'), dev.serial, true);
        add(_('Port'), dev.name);
        add(_('Type'), dev.removable === 'fixed' ? _('Built-in')
            : dev.external ? _('Removable') : _('Unknown'));
        return item;
    }

    _diffNotify(onlineSources, pdoMap, usbAll) {
        const curCharger = new Map();
        for (const s of onlineSources) {
            const port = `port${s.portIndex}`;
            const maxW = pdoMaxWatts(pdoMap[port] ?? []);
            const w = maxW > 0 ? maxW : s.watts;
            curCharger.set(s.portIndex, w == null ? '' : ` · ${watts(w, _)}`);
        }
        const curUsb = new Map(usbAll.map(d => [d.name, d]));

        // first pass only baselines — no notifications for already-plugged devices
        if (this._prevCharger !== null) {
            if (this._settings.get_boolean('notify-charger')) {
                for (const [idx, lbl] of curCharger) {
                    if (!this._prevCharger.has(idx))
                        this._notifier.notify(_('Charger connected'),
                            `${_('Port')} ${idx}${lbl}`, 'battery-full-charging-symbolic');
                }
                for (const idx of this._prevCharger.keys()) {
                    if (!curCharger.has(idx))
                        this._notifier.notify(_('Charger disconnected'),
                            `${_('Port')} ${idx}`, 'battery-missing-symbolic');
                }
            }
            if (this._settings.get_boolean('notify-usb')) {
                for (const [k, d] of curUsb) {
                    if (!this._prevUsb.has(k))
                        this._notifier.notify(_('USB connected'),
                            `${d.title} · ${d.speed}`, 'media-removable-symbolic');
                }
                for (const [k, d] of this._prevUsb) {
                    if (!curUsb.has(k))
                        this._notifier.notify(_('USB disconnected'), d.title, 'media-removable-symbolic');
                }
            }
        }
        this._prevCharger = curCharger;
        this._prevUsb = curUsb;
    }

    _ensurePolling() {
        const mode = this._settings.get_string('panel-mode');
        const showContract = this._chargerActive && mode.includes('-watts');
        const showRate = this._snapshot?.battery && mode.includes('-rate');
        const need = this.menu.isOpen || (this.container.visible && (showContract || showRate));
        if (need && !this._timerId) {
            this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, POLL_SECONDS, () => {
                if (!this._refreshBusy && !this._coalesceId)
                    this.refresh(false, !this.menu.isOpen);
                return GLib.SOURCE_CONTINUE;
            });
        } else if (!need && this._timerId) {
            GLib.Source.remove(this._timerId);
            this._timerId = 0;
        }
    }

    destroy() {
        this._destroyed = true;
        if (this._timerId) {
            GLib.Source.remove(this._timerId);
            this._timerId = 0;
        }
        if (this._coalesceId) {
            GLib.Source.remove(this._coalesceId);
            this._coalesceId = 0;
        }
        if (this._udev) {
            this._udev.disconnectObject(this);
            this._udev.destroy();
            this._udev = null;
        }
        this._settings.disconnectObject(this);
        this.menu.disconnectObject(this);
        this._notifier?.destroy();
        this._notifier = null;
        resetCaches();
        super.destroy();
    }
});
