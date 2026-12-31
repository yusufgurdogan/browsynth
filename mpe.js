// Each input owns its own MPE zone. Channels are zero-based internally.
const MPE = {
    ports: new Map(),
    serial: 0,
    defaults: { mode: 'auto', zone: 0, range: 48, boost: 65 },
    settings: {},

    load() {
        let saved;
        try { saved = JSON.parse(localStorage.getItem('browsynth.mpe')); } catch {}
        this.settings = { ...this.defaults };
        if (['auto', 'mpe', 'standard'].includes(saved?.mode)) this.settings.mode = saved.mode;
        if (saved?.zone === 15) this.settings.zone = 15;
        for (const field of ['range', 'boost']) {
            const n = saved?.[field];
            if (Number.isInteger(n) && (field === 'range' ? n >= 1 && n <= 96 : n >= 0 && n <= 100))
                this.settings[field] = n;
        }
    },

    configure(next, persist = true) {
        const old = this.settings;
        this.settings = { ...old, ...next };
        if (old.mode !== this.settings.mode || old.zone !== this.settings.zone) {
            if (this.ports.size) MIDIHandler.allNotesOff();
            this.ports.clear();
            for (const input of MIDIHandler.inputs) this.port(input);
        } else if (old.range !== this.settings.range) {
            for (const port of this.ports.values()) {
                for (const ch of port.channels) ch.range = null;
                this.update(port, port.manager, 'bend');
            }
        }
        if (persist) {
            try { localStorage.setItem('browsynth.mpe', JSON.stringify(this.settings)); } catch {}
        }
        MidiPanel.refresh();
    },

    neutral() { return { bend: 0, pressure: 0, slide: 64 }; },
    channels() {
        return Array.from({ length: 16 }, () => ({
            ...this.neutral(), pedal: false, msb: 127, lsb: 127, range: null, readings: {}
        }));
    },
    port(input) {
        if (!this.ports.has(input)) {
            const name = [input?.manufacturer, input?.name].filter(Boolean).join(' ');
            const recognized = /seaboard|roli.*\bblocks?\b|\bblocks\b|lightpad/i.test(name);
            const { mode, zone } = this.settings;
            this.ports.set(input, {
                enabled: mode === 'mpe' || (mode === 'auto' && recognized),
                manager: zone, size: 15, channels: this.channels()
            });
        }
        return this.ports.get(input);
    },

    // Preserve the whole velocity range at zero boost and full-scale accents
    // at every setting. A zero-velocity Note On is handled as Note Off below.
    strike(raw) {
        if (!raw) return 0;
        const x = raw / 127;
        return x + this.settings.boost / 100 * (.46 + .54 * Math.sqrt(x) - x);
    },

    voices(port, channel = port.manager) {
        return Object.values(SynthState.activeVoices).filter(v =>
            v.mpe?.port === port && (channel === port.manager || v.mpe.channel === channel));
    },
    pedalDown(voice) {
        if (!voice?.mpe) return false;
        const { port, channel } = voice.mpe;
        return port.channels[channel].pedal || port.channels[port.manager].pedal;
    },
    attach(voice, touch) {
        // Expressive gain follows the patch envelope so Press never cancels
        // the attack or release. The shelf also works on unfiltered patches.
        const output = voice.gainNode || voice.mainGain;
        const color = Synth.audioContext.createBiquadFilter();
        color.type = 'highshelf';
        color.frequency.value = 1450;
        const level = Synth.audioContext.createGain();
        output.disconnect(Synth.compressor);
        output.connect(color);
        color.connect(level);
        level.connect(Synth.compressor);
        voice.mpe = { ...touch, level, color };
        // Combined manager + member bend is expressed in semitones.
        voice.pitchBend.range = 1;
        this.apply(voice, 'all', true);
    },
    bend(port, channel) {
        const ch = port.channels[channel];
        const range = ch.range ?? (channel === port.manager ? 2 : this.settings.range);
        return ch.bend * range;
    },
    apply(voice, gesture, initial = false) {
        const { port, channel, level, color, polyPressure } = voice.mpe;
        const local = port.channels[channel];
        const master = channel === port.manager ? null : port.channels[port.manager];
        if (gesture === 'bend' || gesture === 'all') {
            const semitones = this.bend(port, channel) + (master ? this.bend(port, port.manager) : 0);
            voice.updatePitchBend(semitones, initial);
            if (gesture === 'bend') return;
        }
        const press = Math.min(1, (polyPressure ?? local.pressure) + (master?.pressure || 0));
        const slide = Math.max(-1, Math.min(1, (local.slide - 64 + ((master?.slide ?? 64) - 64)) / 64));
        const now = Voice.now();
        const set = (param, value) => initial ? param.setValueAtTime(value, now)
            : param.setTargetAtTime(value, now, .009);
        if (gesture !== 'slide') set(level.gain, 1 + .58 * Math.sqrt(press));
        set(color.gain, slide * (slide < 0 ? 5 : 10) + press * 3);
        set(voice.filter.detune, voice.filter.type === 'lowpass' ? slide * 950 + press * 450 : 0);
    },
    update(port, channel, gesture, number, polyPressure) {
        for (const voice of this.voices(port, channel)) {
            if (voice.mpe.released || (number != null && voice.mpe.number !== number)) continue;
            if ((gesture === 'pressure' || gesture === 'all') && (voice.mpe.channel === channel || number != null))
                voice.mpe.polyPressure = polyPressure;
            this.apply(voice, gesture);
        }
    },

    note(port, channel, number, on, velocity) {
        const name = applyOctaveShift(MIDIHandler.midiNoteToName(number));
        const sequenced = SynthState.arpeggiator.isOn || SynthState.cthulhu?.enabled;
        const held = this.voices(port, channel).filter(v => v.mpe.channel === channel && !v.mpe.released);
        for (const voice of held) {
            if (voice.mpe.number !== number) continue;
            voice.mpe.released = true;
            // A fast lift dampens the tail. A Note On of zero carries no Lift.
            voice.mpe.tail = velocity == null || on ? 1 : 1.25 - .95 * velocity / 127;
            Voice.release(voice.key, on);
        }
        if (on && name) {
            const key = 'mpe:' + ++this.serial;
            Voice.play(name, false, this.strike(velocity), { port, channel, number, key, strike: velocity / 127 });
        } else if (!on) {
            if (sequenced && name) Voice.release(name);
            if (channel !== port.manager && !held.some(v => !v.mpe.released)) {
                Object.assign(port.channels[channel], this.neutral());
                port.channels[channel].readings = {};
            }
        }
    },

    clear(port, channel = port.manager) {
        for (const voice of this.voices(port, channel)) Voice.release(voice.key, true);
        port.channels.forEach((ch, i) => {
            if (channel === port.manager || channel === i) Object.assign(ch, this.neutral(), { pedal: false, readings: {} });
        });
    },
    reset() {
        for (const port of this.ports.values()) this.clear(port);
        MidiPanel.reset();
    },
    disconnect(input) {
        const port = this.ports.get(input);
        if (!port) return false;
        this.clear(port);
        this.ports.delete(input);
        MidiPanel.reset();
        return port.enabled && !SynthState.arpeggiator.isOn && !SynthState.cthulhu?.enabled;
    },

    // Registered parameters 0,6 (MPE configuration) and 0,0 (pitch sensitivity).
    parameter(port, channel, cc, value) {
        const ch = port.channels[channel];
        if (cc === 101) ch.msb = value;
        else if (cc === 100) ch.lsb = value;
        else if (cc === 99 || cc === 98) ch.msb = ch.lsb = 127;
        else if (cc === 6 && ch.msb === 0 && ch.lsb === 6 && (channel === 0 || channel === 15)) {
            if (this.settings.mode === 'auto' && (value || channel === port.manager)) {
                this.clear(port);
                port.manager = channel;
                port.size = Math.min(15, value);
                port.enabled = value > 0;
                MidiPanel.refresh();
            }
        } else if (cc === 6 && ch.msb === 0 && ch.lsb === 0 && port.enabled) {
            ch.range = Math.min(96, value);
            this.update(port, channel, 'bend');
        } else return false;
        return true;
    },

    receive(input, channel, command, a, b) {
        const port = this.port(input);
        if (command === 11 && this.parameter(port, channel, a, b)) return true;
        if (!port.enabled || Math.abs(channel - port.manager) > port.size) return false;
        const ch = port.channels[channel];
        if (command === 9 || command === 8) {
            const on = command === 9 && b > 0;
            MidiPanel.observe(port, channel, on ? 'strike' : 'lift', b);
            this.note(port, channel, a, on, command === 9 && !on ? null : b);
        } else if (command === 14) {
            const raw = (b << 7 | a) - 8192;
            ch.bend = raw / (raw < 0 ? 8192 : 8191);
            this.update(port, channel, 'bend');
            MidiPanel.observe(port, channel, 'glide', this.bend(port, channel));
        } else if (command === 13 || command === 10) {
            if (command === 13) {
                ch.pressure = a / 127;
                this.update(port, channel, 'pressure');
            } else this.update(port, channel, 'pressure', a, b / 127);
            MidiPanel.observe(port, channel, 'press', command === 13 ? a : b);
        } else if (command === 11) {
            if (a === 74) {
                ch.slide = b;
                this.update(port, channel, 'slide');
                MidiPanel.observe(port, channel, 'slide', b);
            } else if (a === 64) {
                ch.pedal = b >= 64;
                if (!ch.pedal) Sustain.flush();
            } else if (a === 120 || a === 123) {
                if (SynthState.arpeggiator.isOn || SynthState.cthulhu?.enabled) MIDIHandler.allNotesOff();
                else this.clear(port, channel);
            } else if (a === 121) {
                Object.assign(ch, this.neutral(), { pedal: false });
                this.update(port, channel, 'all');
                Sustain.flush();
            } else if (channel === port.manager && [1, 7, 71, 91].includes(a)) MIDIHandler.handleCC(a, b);
        }
        return true;
    }
};

const MidiPanel = {
    gestures: ['strike', 'press', 'glide', 'slide', 'lift'],
    meters: {},
    init() {
        MPE.load();
        this.dialog = $('midiDialog');
        for (const gesture of this.gestures) {
            const cell = document.createElement('div');
            cell.innerHTML = '<span>' + gesture + '</span><b></b><i></i>';
            $('mpeMeters').append(cell);
            this.meters[gesture] = cell;
        }
        const open = () => {
            this.dialog.showModal();
            this.refresh();
        };
        const connect = () => {
            if (Studio.enableAudio()) MIDIHandler.init();
        };
        $('midiSettingsButton').onclick = open;
        $('midiEnableButton').onclick = () => { open(); connect(); };
        $('midiConnect').onclick = connect;
        $('midiMode').onchange = e => MPE.configure({ mode: e.target.value });
        $('mpeZone').onchange = e => MPE.configure({ zone: Number(e.target.value) });
        $('mpeRange').onchange = e => {
            if (e.target.validity.valid) MPE.configure({ range: Number(e.target.value) });
            else e.target.value = MPE.settings.range;
        };
        $('mpeBoost').oninput = e => MPE.configure({ boost: Number(e.target.value) });
        $('midiReset').onclick = () => MPE.configure(MPE.defaults);
        this.reset();
    },
    refresh() {
        if (!this.dialog?.open) return;
        const { status, inputs } = MIDIHandler;
        const messages = {
            connecting: 'Allow MIDI access in your browser.',
            disconnected: 'Listening for a MIDI keyboard…',
            denied: 'MIDI access was blocked. Allow MIDI in site settings and try again.',
            unsupported: 'MIDI is unavailable here. Try Chrome or Edge on localhost or HTTPS.'
        };
        const names = inputs.map(input => {
            const port = MPE.port(input);
            return (input.name || 'MIDI input') + ' · ' + (port.enabled ? 'MPE' : 'Standard');
        });
        $('midiStatus').textContent = names.join(' / ') || messages[status] || 'Connect a keyboard to play.';
        $('midiConnect').hidden = ['connected', 'disconnected', 'connecting', 'unsupported'].includes(status);
        const { mode, boost, range, zone } = MPE.settings;
        $('midiMode').value = mode;
        $('mpeZone').value = zone;
        $('mpeRange').value = range;
        $('mpeBoost').value = boost;
        $('mpeBoostValue').textContent = boost + '%';
        $('mpeControls').hidden = mode === 'standard';
        $('midiStandard').hidden = mode !== 'standard';
        $('mpeHint').textContent = mode === 'auto' && inputs.length && !inputs.some(i => MPE.port(i).enabled)
            ? 'Using a Seaboard? Choose Seaboard / MPE above to enable Light touch.'
            : 'Turn up to hear softer strikes. At 0% you get the original velocity.';
        this.draw();
    },
    reset() {
        this.values = {};
        this.refresh();
    },
    observe(port, channel, gesture, value) {
        // Keep the last reading available when reopening the panel. Never
        // redraw the UI at the controller's much higher MIDI message rate.
        if (!this.values) return;
        const readings = port.channels[channel].readings;
        readings[gesture] = value;
        readings.channel = channel + 1;
        // Idle channels often send resets after note-off. Keep the last
        // played finger on screen while these prepare the next strike.
        if (readings.strike == null) return;
        this.values = readings;
        if (this.dialog.open && !this.pending) {
            this.pending = requestAnimationFrame(() => {
                this.pending = null;
                if (this.dialog.open) this.draw();
            });
        }
    },
    draw() {
        const { channel } = this.values;
        $('mpeNote').textContent = channel ? 'Channel ' + channel : 'Play your Seaboard';
        for (const gesture of this.gestures) {
            const cell = this.meters[gesture];
            const value = this.values[gesture];
            let label = value ?? '–';
            let fraction = (value || 0) / 127;
            if (value != null && gesture === 'strike') {
                fraction = MPE.strike(value);
                label = value + '→' + Math.round(127 * fraction);
            }
            if (value != null && gesture === 'glide') {
                fraction = Math.min(1, Math.abs(value) / MPE.settings.range);
                label = (value > 0 ? '+' : '') + value.toFixed(1);
            }
            cell.querySelector('b').textContent = label;
            cell.querySelector('i').style.setProperty('--reading', (fraction * 100) + '%');
        }
    }
};
