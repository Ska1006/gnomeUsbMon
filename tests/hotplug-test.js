// Verify discovery after an initially empty power_supply directory.
import GLib from 'gi://GLib';

const root = GLib.dir_make_tmp('usb-mon-XXXXXX');
const base = `${root}/sys/class/power_supply`;
const files = [];
function write(path, value) {
    const file = `${base}/${path}`;
    GLib.file_set_contents(file, value);
    files.push(file);
}

try {
    GLib.mkdir_with_parents(base, 0o700);
    GLib.setenv('GNOME_USB_MON_SYSFS_ROOT', root, true);
    const {acOnline, readBattery} = await import('../lib/power.js');
    if (await acOnline() || await readBattery())
        throw new Error('Unexpected power source');
    GLib.mkdir_with_parents(`${base}/AC`, 0o700);
    GLib.mkdir_with_parents(`${base}/BAT0`, 0o700);
    write('AC/type', 'Mains');
    write('AC/online', '1');
    write('BAT0/type', 'Battery');
    write('BAT0/status', 'Discharging');
    write('BAT0/power_now', '-7350000');
    const battery = await readBattery();
    if (!await acOnline() || !battery?.discharging || battery.watts !== 7.35)
        throw new Error('Late power sources were not detected correctly');
    print('  ok   AC and battery hotplug');
} finally {
    for (const file of files)
        GLib.unlink(file);
    for (const dir of [`${base}/AC`, `${base}/BAT0`, base, `${root}/sys/class`, `${root}/sys`, root])
        GLib.rmdir(dir);
}
