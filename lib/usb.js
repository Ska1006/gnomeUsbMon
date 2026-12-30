// USB device enumeration via GUdev. Sync (fast C calls + tiny sysfs attrs).
// The GUdev.Client is passed in (reused from UdevMonitor).

// bDeviceClass (hex) → human-readable. 00 = class defined at the interface level.
const N_ = text => text;
const CLASS_NAMES = {
    0x00: N_('Per interface'),
    0x01: N_('Audio'),
    0x02: N_('Communications'),
    0x03: 'HID',
    0x05: N_('Physical'),
    0x06: N_('Image'),
    0x07: N_('Printer'),
    0x08: N_('Mass Storage'),
    0x09: N_('Hub'),
    0x0a: 'CDC-Data',
    0x0b: N_('Smart Card'),
    0x0d: N_('Content Security'),
    0x0e: N_('Video'),
    0x0f: N_('Healthcare'),
    0x10: N_('Audio/Video'),
    0x11: N_('Billboard'),
    0xdc: N_('Diagnostic'),
    0xe0: N_('Wireless'),
    0xef: N_('Misc'),
    0xfe: N_('App Specific'),
    0xff: N_('Vendor Specific'),
};

function className(hex, translate) {
    return CLASS_NAMES[hex] ? translate(CLASS_NAMES[hex]) : `0x${hex.toString(16).padStart(2, '0')}`;
}

// bDeviceClass → symbolic icon (all present in Adwaita).
const CLASS_ICONS = {
    0x08: 'drive-harddisk-usb-symbolic', // Mass Storage
    0x03: 'input-keyboard-symbolic',     // HID
    0x01: 'audio-headphones-symbolic',   // Audio
    0x06: 'camera-web-symbolic',         // Image
    0x0e: 'camera-web-symbolic',         // Video
    0x07: 'printer-symbolic',            // Printer
    0x09: 'view-grid-symbolic',          // Hub
    0x02: 'network-wireless-symbolic',   // Communications
    0xe0: 'network-wireless-symbolic',   // Wireless
};

/** Icon for a device by bDeviceClass. */
export function usbIconName(classHex) {
    return CLASS_ICONS[classHex] ?? 'media-removable-symbolic';
}

/** Mbps → USB generation label. */
function speedLabel(mbps) {
    switch (mbps) {
    case 1: case 2: return `LS ${(1.5).toLocaleString()}M`;
    case 12: return 'FS 12M';
    case 480: return 'HS 480M';
    case 5000: return '5G';
    case 10000: return '10G';
    case 20000: return '20G';
    default: return mbps ? `${mbps}M` : '—';
    }
}

/**
 * List of USB devices. Root hubs (usbN) are filtered out.
 * @param {GUdev.Client} client — the reused client (from UdevMonitor).
 */
export function listUsbDevices(client, translate = N_) {
    const out = [];
    let devices;
    try {
        devices = client.query_by_subsystem('usb');
    } catch {
        return out;
    }
    for (const d of devices) {
        if (d.get_devtype() !== 'usb_device')
            continue;
        const name = d.get_name(); // '1-2' | 'usb1'
        if (/^usb\d+$/.test(name))
            continue; // root hub

        const prop = k => d.get_property(k);
        const attr = a => d.get_sysfs_attr(a);

        const vendor = prop('ID_VENDOR') || attr('manufacturer') || '';
        const model = prop('ID_MODEL') || attr('product') || '';
        const vid = (prop('ID_VENDOR_ID') || attr('idVendor') || '').toLowerCase();
        const pid = (prop('ID_MODEL_ID') || attr('idProduct') || '').toLowerCase();
        const speedRaw = parseInt(attr('speed') || '0', 10);
        const classHex = parseInt(attr('bDeviceClass') || '00', 16) || 0;
        // removable: 'removable' (external port) | 'fixed' (built-in) | 'unknown'
        const removable = attr('removable') || 'unknown';
        const maxPower = attr('bMaxPower') || ''; // requested current, e.g. "500mA"

        const title = (`${vendor} ${model}`).trim() || `USB ${vid}:${pid}`;

        out.push({
            name,
            title,
            vidpid: `${vid}:${pid}`,
            classHex,
            className: className(classHex, translate),
            speed: speedLabel(speedRaw),
            removable,
            external: removable === 'removable',
            maxPower,
            driver: d.get_driver() || attr('driver') || '',
            serial: prop('ID_SERIAL_SHORT') || attr('serial') || '',
        });
    }
    // Stable order by port path.
    out.sort((a, b) => a.name.localeCompare(b.name, undefined, {numeric: true}));
    return out;
}

/**
 * Whether a device is ignored for hide-when-idle.
 * ignoreList: strings "vid:pid" or "class:XX" (hex).
 */
export function isIgnored(dev, ignoreList) {
    if (!ignoreList || !ignoreList.length)
        return false;
    const classTok = `class:${dev.classHex.toString(16).padStart(2, '0')}`;
    return ignoreList.includes(dev.vidpid) || ignoreList.includes(classTok);
}
