import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Static checks of the WPF installer that run on every platform; the C# itself only compiles on Windows.
const read = path => readFileSync(resolve(path), 'utf8');
const theme = read('src/DesktopTheme.xaml');
const brand = JSON.parse(read('../client/src/theme/brand-colors.json'));
const neutrals = read('../desktop-ui/src/theme.ts');

const brush = key => {
  const match = theme.match(new RegExp(`<SolidColorBrush x:Key="${key}" Color="#([0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})"/>`));
  assert.ok(match, `DesktopTheme.xaml declares ${key}`);
  return match[1].toLowerCase();
};
const darkNeutral = name => {
  const match = neutrals.match(new RegExp(`^\\s*${name}: \\["[^"]+", "([^"]+)"\\]`, 'm'));
  assert.ok(match, `theme.ts desktopNeutrals has ${name}`);
  return match[1];
};
// WPF writes alpha first: rgba(255,255,255,0.065) is #11FFFFFF.
const argb = value => {
  if (value.startsWith('#')) return value.slice(1).toLowerCase();
  const [r, g, b, a] = value.match(/[\d.]+/g).map(Number);
  return [Math.round(a * 255), r, g, b].map(channel => channel.toString(16).padStart(2, '0')).join('');
};

test('installer brand colours are brand-colors.json dark values', () => {
  for (const [key, token] of [['Accent', 'accent'], ['AccentFill', 'accentFill'], ['AccentHover', 'accentHover'], ['Danger', 'danger']]) {
    assert.equal(brush(key), argb(brand[token][1]), `${key} = ${token}`);
  }
});

test('installer neutrals are the desktop dark neutrals', () => {
  for (const [key, name] of [['Background', 'sheet'], ['Sidebar', 'inset'], ['Primary', 'label'], ['Secondary', 'secondaryLabel'], ['Tertiary', 'tertiaryLabel'], ['Line', 'separatorStrong'], ['Fill', 'fill'], ['FillStrong', 'fillStrong']]) {
    assert.equal(brush(key), argb(darkNeutral(name)), `${key} = desktopNeutrals.${name}`);
  }
});

test('button hover and press tint with Fill / FillStrong instead of fading', () => {
  const triggers = [...theme.matchAll(/<Trigger Property="(IsMouseOver|IsPressed)" Value="True">(.*?)<\/Trigger>/g)];
  assert.ok(triggers.length >= 4, 'both button templates declare hover and press');
  for (const [, property, setters] of triggers) assert.doesNotMatch(setters, /Property="Opacity"/, `${property} must not change opacity`);
  assert.match(theme, /<Trigger Property="IsMouseOver" Value="True"><Setter TargetName="Tint" Property="Background" Value="\{DynamicResource Fill\}"\/>/);
  assert.match(theme, /<Trigger Property="IsPressed" Value="True"><Setter TargetName="Tint" Property="Background" Value="\{DynamicResource FillStrong\}"\/>/);
});

test('installer window text goes through InstallerText and the window fits the work area', () => {
  const cjkLiteral = /"(?:[^"\\]|\\.)*[\u3040-\u30ff\u4e00-\u9fff](?:[^"\\]|\\.)*"/;
  for (const file of ['src/Installer.cs', 'src/InstallerEngine.cs', 'src/InstallerUpdate.cs']) {
    const code = read(file).split('\n').filter(line => !line.trim().startsWith('//')).join('\n');
    assert.doesNotMatch(code, cjkLiteral, `${file} has no hard-coded Chinese or Japanese text`);
  }
  const installer = read('src/Installer.cs');
  assert.match(installer, /MaxHeight = Math\.Max\(\d+, SystemParameters\.WorkArea\.Height - \d+\)/);
  assert.match(installer, /Style = \(Style\)FindResource\("PrimaryButton"\)/);
  assert.doesNotMatch(installer, /primary = new Button \{[^}]*Background =/, 'a local Background would hide the primary hover and disabled states');
});

test('every compiler call that builds installer sources includes the language table', () => {
  for (const file of ['scripts/installer.mjs', 'scripts/update-e2e.mjs', 'test/installer.test.mjs', 'test/installer-update.test.mjs']) {
    assert.match(read(file), /InstallerText\.cs/, `${file} compiles InstallerText.cs`);
  }
  // Their assertions are the Chinese strings, whatever language the CI runner's Windows uses.
  assert.match(read('scripts/update-e2e.mjs'), /LINKSHELL_INSTALLER_LANG: 'zh'/);
  assert.match(read('test/installer.test.mjs'), /LINKSHELL_INSTALLER_LANG: 'zh'/);
});
