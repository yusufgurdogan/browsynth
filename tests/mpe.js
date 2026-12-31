'use strict';

async function checkMPE(frame, report) {
    const { Synth, SynthState, Studio, MPE, MidiPanel, MIDIHandler, Sustain, FACTORY_PATCHES } = frame.contentWindow.BrowsynthTest;
    const block = {name:'Seaboard BLOCK'}, keyboard = {name:'Ordinary keyboard'};
    const send = (input, ...data) => MIDIHandler.onMessage({data:new Uint8Array(data), target:input});
    const play = (...data) => send(block,...data);
    const voices = () => Object.values(SynthState.activeVoices);
    const settings = MPE.settings, context = Synth.audioContext;
    const prepare = name => {
        Studio.stopAll();
        const ctx = new OfflineAudioContext(2,72000,48000);
        Synth.initAudioContext(ctx);
        Studio.selectPatch(FACTORY_PATCHES.find(p => p.name === name),false);
        return ctx;
    };
    try {
        // No MIDI permission, device connection or browser preference changes.
        MPE.settings = {...MPE.defaults};
        const curve = Array.from({length:127},(_,i)=>MPE.strike(i+1));
        report(MPE.strike(0)===0 && curve[0]>.2 && curve.at(-1)===1 && curve.every((x,i)=>!i || x>curve[i-1]),
            'All 127 strikes have distinct strengths, including very light touches');
        MPE.configure({boost:0},false);
        report(MPE.strike(8)===8/127,'Zero boost restores the original playing strength');
        MPE.configure(MPE.defaults,false);
        const render = async (name,velocity,device) => {
            const ctx = prepare(name);
            send(device,0x91,60,velocity);
            if(name==='Studio Grand' && velocity===8 && device===block) {
                report(voices()[0].sources.length===1,'Light touch preserves the quietest recorded piano layer');
            }
            const data = (await ctx.startRendering()).getChannelData(0);
            return Math.sqrt(data.reduce((sum,x)=>sum+x*x,0)/data.length);
        };
        for (const name of ['Soft Focus','Mainstage','Studio Grand']) {
            const plain = await render(name,8,keyboard);
            const soft = await render(name,8,block);
            const firm = await render(name,112,block);
            const dB = ratio => (20*Math.log10(ratio)).toFixed(1);
            report(soft>plain*1.5 && firm>soft*1.1 && plain>0,
                name + ' at velocity 8 gains ' + dB(soft/plain) + ' dB with Light touch, with ' +
                dB(firm/soft) + ' dB more at 112');
        }
        const ctx = prepare('Soft Focus');
        const cutoff = SynthState.controls.filterCutoff.value;
        play(0xe1,0,80); // +12 semitones before strike
        play(0x91,60,8); play(0x92,60,90);
        const [a,b] = voices();
        report(voices().length===2 && a.note===b.note && a.key!==b.key &&
            Math.abs(a.pitchBend.bend-12)<.01 && b.pitchBend.bend===0,'Same pitch, independent fingers and pre-strike bends');
        play(0xd1,100); play(0xb1,74,120);
        MidiPanel.draw();
        report(MidiPanel.meters.strike.textContent.includes('8→52') && MidiPanel.meters.press.textContent.includes('100'),
            'The touch monitor reports the strike and pressure from the same channel');
        play(0xe0,127,127);
        send(keyboard,0x90,65,50); send(keyboard,0xe0,0,0);
        const standard = SynthState.activeVoices.F4;
        await ctx.startRendering();
        report(standard.pitchBend.bend===-1 && Math.abs(a.pitchBend.bend-14)<.01 && b.pitchBend.bend===2 &&
            Math.abs(a.subOsc.detune.value-1400)<1,'Member and manager Glide combine without interference from a second keyboard');
        report(a.mpe.level.gain.value>1.4 && b.mpe.level.gain.value===1 && a.mpe.color.gain.value>7 &&
            b.mpe.color.gain.value===0 && SynthState.controls.filterCutoff.value===cutoff,
            'Press and Slide change only the intended finger and leave the patch cutoff intact');
        play(0xb0,64,127); play(0x81,60,127);
        play(0xe1,0,64); play(0x91,62,30);
        report(a.mpe.released && a.mpe.tail<.4 && Sustain.pending.has(a.key) && a.pitchBend.bend>13 &&
            voices().at(-1).pitchBend.bend===2,'Fast Lift shortens the tail and pedal-held notes ignore reused channels');
        play(0xb0,64,0);
        report(!voices().includes(a) && voices().includes(b) && !Sustain.pending.size,
            'Releasing a pedal keeps the second finger on the same pitch sounding');
        play(0x92,60,0);
        report(!voices().includes(b) && b.mpe.tail===1,'Zero strike is a note-off with neutral Lift');
        MPE.disconnect(block);
        report(voices().length===1 && voices()[0]===standard,'Unplugging the BLOCK leaves the regular keyboard playing');

        prepare('Studio Grand');
        const generic = {name:'USB MIDI'};
        const message = (...data) => send(generic,...data);
        message(0xb0,101,0); message(0xb0,100,6); message(0xb0,6,15);
        message(0xb1,101,0); message(0xb1,100,0); message(0xb1,6,12);
        message(0x91,60,40); message(0xe1,127,127); message(0xa1,60,89);
        report(voices()[0].pitchBend.bend===12 && voices()[0].mpe.polyPressure===89/127,
            'MPE zone announcement, custom pitch range and polyphonic aftertouch on piano');
        message(0xb0,123,0);
        report(!voices().length,'Manager all-notes-off clears MPE piano voices');
        for(let n=0;n<20;n++)play(0x91+n%15,48+n,40);
        report(voices().length===16,'MPE respects the 16-voice limit');
        MIDIHandler.allNotesOff();
        report(!voices().length && !SynthState.activeNotes.size && !Sustain.pending.size,'Panic clears every finger');

        prepare('Velvet Keys');
        MPE.configure({mode:'mpe',zone:15},false);
        message(0xed,0,0); message(0x9d,64,20); message(0x9e,64,100);
        message(0xef,127,127);
        const [upper,other] = voices();
        report(upper.pitchBend.bend===-46 && other.pitchBend.bend===2,
            'Manual MPE handles a generic port and upper-zone manager bends');
        message(0xbd,123,0);
        report(voices().length===1 && voices()[0]===other,'Member all-notes-off leaves the other channel sounding');
        MPE.configure({mode:'standard'},false);
        play(0x91,60,8);
        report(voices().length===1 && !voices()[0].mpe && voices()[0].key==='C4',
            'Switching to Standard MIDI clears MPE voices and overrides automatic detection');
        MPE.configure(MPE.defaults,false);
        play(0x91,60,1); play(0xb1,74,0); play(0xd1,127); play(0xe1,0,0); play(0x81,60,64);
        play(0x91,62,1);
        const next = voices()[0];
        report(next.pitchBend.bend===0 && next.mpe.level.gain.value===1 && next.mpe.color.gain.value===0,
            'A reused channel starts with neutral Glide, Press and Slide');
        play(0xb1,64,127); Sustain.set('test',true); play(0x81,62,1);
        Sustain.set('test',false);
        const sustained = voices().includes(next);
        play(0xb1,64,0);
        report(sustained && !voices().length,'Both sustain sources must lift before the note ends');
        play(0x91,64,60); play(0x92,67,60);
        const arp = SynthState.controls.arpToggle;
        arp.checked = true;
        arp.dispatchEvent(new frame.contentWindow.Event('change'));
        const held = SynthState.arpeggiator.notes.slice();
        play(0x81,64,64); play(0x82,67,64);
        report(held.join()==='E4,G4' && !SynthState.arpeggiator.notes.length,
            'Switching to the arpeggiator uses pitches and accepts the original finger releases');
        arp.checked = false;
        arp.dispatchEvent(new frame.contentWindow.Event('change'));
    } finally {
        Studio.stopAll();
        for(const device of [block,keyboard])MPE.disconnect(device);
        MPE.ports.clear();
        MPE.settings = settings;
        Synth.audioContext = context;
    }
}
