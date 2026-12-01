import settings from '../state/Settings.js';
import { playSfx } from '../audio/gameAudio.js';

// A small gear button (top bar) that opens a panel for control settings.
// It only talks to the Settings module (joystick side, sound on/off, music and effects volume);
// the Settings module and the audio layer do the rest.

const GEAR_SVG =
  '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
  '<circle cx="12" cy="12" r="8.4" fill="none" stroke="currentColor" stroke-width="3.4" stroke-dasharray="3.3 3.3"/>' +
  '<circle cx="12" cy="12" r="7" fill="currentColor"/>' +
  '<circle class="gear-hole" cx="12" cy="12" r="2.8"/>' +
  '</svg>';

const JOYSTICK_OPTIONS = [
  { value: 'left', label: 'Left' },
  { value: 'right', label: 'Right' },
];

export default class SettingsPanel {
  /**
   * @param {object} options
   * @param {HTMLElement} options.buttonHost  where the gear button is mounted
   * @param {HTMLElement} options.panelHost   where the panel is mounted
   */
  constructor({ buttonHost, panelHost } = {}) {
    this.buttonHost = buttonHost;
    this.panelHost = panelHost;
    this.isOpen = false;
    this.enabled = false;
    this.segments = new Map();
    this.sliders = new Map();

    if (!buttonHost || !panelHost) {
      console.warn('SettingsPanel: mount elements not found, settings UI disabled.');
      return;
    }

    this.build();
    this.bind();
    this.render();
    this.enabled = true;
  }

  /* -------------------------------------------------------------- setup */

  build() {
    // Gear button
    this.button = document.createElement('button');
    this.button.type = 'button';
    this.button.className = 'settings-btn';
    this.button.setAttribute('aria-label', 'Open settings');
    this.button.setAttribute('aria-expanded', 'false');
    this.button.setAttribute('aria-controls', 'settings-panel');
    this.button.innerHTML = GEAR_SVG;

    // Panel
    this.panel = document.createElement('section');
    this.panel.id = 'settings-panel';
    this.panel.className = 'settings-panel';
    this.panel.hidden = true;
    this.panel.setAttribute('aria-label', 'Settings');

    const header = document.createElement('div');
    header.className = 'settings-header';

    const title = document.createElement('h2');
    title.className = 'settings-title';
    title.textContent = 'Settings';

    this.closeButton = document.createElement('button');
    this.closeButton.type = 'button';
    this.closeButton.className = 'settings-close';
    this.closeButton.setAttribute('aria-label', 'Close settings');
    this.closeButton.textContent = '\u2715';

    header.append(title, this.closeButton);

    const label = document.createElement('p');
    label.className = 'settings-label';
    label.id = 'setting-joystick-label';
    label.textContent = 'Joystick Position';

    const group = document.createElement('div');
    group.className = 'segmented';
    group.setAttribute('role', 'group');
    group.setAttribute('aria-labelledby', 'setting-joystick-label');

    JOYSTICK_OPTIONS.forEach(({ value, label: text }) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'segment';
      btn.dataset.side = value;

      const icon = document.createElement('span');
      icon.className = 'segment-icon';
      icon.setAttribute('aria-hidden', 'true');

      const name = document.createElement('span');
      name.className = 'segment-label';
      name.textContent = text;

      btn.append(icon, name);
      group.appendChild(btn);
      this.segments.set(value, btn);
    });

    const hint = document.createElement('p');
    hint.className = 'settings-hint';
    hint.textContent = 'Moves the on-screen joystick. Saved on this device.';

    // Sound: an on/off switch and two volume sliders. All saved on this device.
    const soundLabel = document.createElement('p');
    soundLabel.className = 'settings-label';
    soundLabel.id = 'setting-sound-label';
    soundLabel.textContent = 'Sound';

    this.muteButton = document.createElement('button');
    this.muteButton.type = 'button';
    this.muteButton.className = 'sound-toggle';
    this.muteButton.setAttribute('role', 'switch');
    this.muteButton.setAttribute('aria-labelledby', 'setting-sound-label');

    const musicRow = this.buildSlider('music', 'Music');
    const sfxRow = this.buildSlider('sfx', 'Effects');

    const soundHint = document.createElement('p');
    soundHint.className = 'settings-hint';
    soundHint.textContent = 'Music and effects volume. Saved on this device.';

    this.panel.append(header, label, group, hint, soundLabel, this.muteButton, musicRow, sfxRow, soundHint);

    this.buttonHost.appendChild(this.button);
    this.panelHost.appendChild(this.panel);
  }

  // One labelled volume slider (0 to 100 in steps of 5). `kind` is 'music' or 'sfx'.
  buildSlider(kind, text) {
    const row = document.createElement('div');
    row.className = 'slider-row';

    const name = document.createElement('label');
    name.className = 'slider-name';
    name.setAttribute('for', `setting-${kind}-volume`);
    name.textContent = text;

    const input = document.createElement('input');
    input.type = 'range';
    input.id = `setting-${kind}-volume`;
    input.className = 'slider';
    input.min = '0';
    input.max = '100';
    input.step = '5';

    const value = document.createElement('span');
    value.className = 'slider-value';
    value.setAttribute('aria-hidden', 'true');

    row.append(name, input, value);
    this.sliders.set(kind, { input, value });
    return row;
  }

  bind() {
    this.onToggle = () => (this.isOpen ? this.close() : this.open());
    this.onClose = () => this.close(true);

    this.onSegment = (e) => {
      const btn = e.target.closest('.segment');
      if (btn && this.panel.contains(btn)) {
        settings.setJoystickSide(btn.dataset.side);
        playSfx('ui-tap');
      }
    };

    this.onMute = () => {
      settings.setAudioMuted(!settings.audioMuted);
      playSfx('ui-tap'); // refused while muted, so only the 'sound on' tap is heard
    };

    // Dragging a slider changes the volume as it moves; letting go of the effects slider plays a
    // sample tap at the new level.
    this.sliderHandlers = [];
    this.sliders.forEach(({ input }, kind) => {
      const onInput = () => {
        const level = Number(input.value) / 100;
        if (kind === 'music') settings.setMusicVolume(level);
        else settings.setSfxVolume(level);
      };
      const onChange = () => {
        if (kind === 'sfx') playSfx('ui-tap');
      };
      input.addEventListener('input', onInput);
      input.addEventListener('change', onChange);
      this.sliderHandlers.push({ input, onInput, onChange });
    });

    // Tapping anywhere outside the panel / gear closes it.
    this.onOutside = (e) => {
      if (!this.isOpen) return;
      if (this.panel.contains(e.target) || this.button.contains(e.target)) return;
      this.close();
    };

    this.onKey = (e) => {
      if (e.key === 'Escape' && this.isOpen) this.close(true);
    };

    this.onSettingChanged = () => this.render();

    this.button.addEventListener('click', this.onToggle);
    this.closeButton.addEventListener('click', this.onClose);
    this.panel.addEventListener('click', this.onSegment);
    this.muteButton.addEventListener('click', this.onMute);
    document.addEventListener('pointerdown', this.onOutside, true);
    window.addEventListener('keydown', this.onKey);
    settings.on('joystick-side-changed', this.onSettingChanged);
    settings.on('audio-changed', this.onSettingChanged);
  }

  /* --------------------------------------------------------------- state */

  render() {
    const current = settings.joystickSide;
    this.segments.forEach((btn, value) => {
      btn.setAttribute('aria-pressed', String(value === current));
    });

    const muted = settings.audioMuted;
    this.muteButton.setAttribute('aria-checked', String(!muted));
    this.muteButton.textContent = muted ? 'Sound off' : 'Sound on';
    this.panel.dataset.muted = String(muted);
    this.sliders.forEach(({ input, value }, kind) => {
      const level = Math.round((kind === 'music' ? settings.musicVolume : settings.sfxVolume) * 100);
      if (Number(input.value) !== level) input.value = String(level); // never fights a drag in progress
      value.textContent = `${level}%`;
      input.setAttribute('aria-valuetext', `${level} percent`);
    });
  }

  open() {
    const wasOpen = this.isOpen;
    this.isOpen = true;
    this.panel.hidden = false;
    this.button.setAttribute('aria-expanded', 'true');
    this.button.setAttribute('aria-label', 'Close settings');
    if (!wasOpen) playSfx('ui-tap');
  }

  close(returnFocus = false) {
    const wasOpen = this.isOpen;
    this.isOpen = false;
    this.panel.hidden = true;
    this.button.setAttribute('aria-expanded', 'false');
    this.button.setAttribute('aria-label', 'Open settings');
    if (returnFocus) this.button.focus();
    if (wasOpen) playSfx('ui-tap');
  }

  /* ------------------------------------------------------------- cleanup */

  destroy() {
    if (!this.enabled) return;
    this.button.removeEventListener('click', this.onToggle);
    this.closeButton.removeEventListener('click', this.onClose);
    this.panel.removeEventListener('click', this.onSegment);
    this.muteButton.removeEventListener('click', this.onMute);
    this.sliderHandlers.forEach(({ input, onInput, onChange }) => {
      input.removeEventListener('input', onInput);
      input.removeEventListener('change', onChange);
    });
    document.removeEventListener('pointerdown', this.onOutside, true);
    window.removeEventListener('keydown', this.onKey);
    settings.off('joystick-side-changed', this.onSettingChanged);
    settings.off('audio-changed', this.onSettingChanged);
    this.button.remove();
    this.panel.remove();
    this.enabled = false;
  }
}