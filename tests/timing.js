'use strict';

// Rhythm is checked against a hand-driven clock with late, uneven timer calls,
// so the results do not depend on how busy the browser is.
async function checkTiming(frame, report) {
    const win=frame.contentWindow, doc=win.document, $=id=>doc.getElementById(id);
    const {Synth,SynthState,Voice,Studio,Tempo,Transport,Arpeggiator,Cthulhu,BeatClock,TranceGate,MIDIHandler,
        TuningSystem,WavetableEditor,Envelope,Sustain,FACTORY_PATCHES}=win.BrowsynthTest;
    const change=(id,checked)=>{$(id).checked=checked;$(id).dispatchEvent(new win.Event('change'));};
    const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
    const clean=()=>{Studio.stopAll();change('arpToggle',false);SynthState.cthulhu.enabled=false;Studio.selectPatch(FACTORY_PATCHES[0],false);Transport.clients.clear();};
    const savedContext=Synth.audioContext, savedBpm=Tempo.bpm;
    Synth.initAudioContext(new OfflineAudioContext(2,48000,48000));
    clean();

    // Press a key 317 ms into a running pump and compare 60 s of notes to the beat.
    const run=(engine,start,stop)=>{
        const real={context:Synth.audioContext,play:Voice.play,release:Voice.release,kick:Synth.triggerKick,gate:TranceGate.scheduleStep,side:Synth.sidechainGain,gateGain:Synth.gateGain};
        const param={setValueAtTime(){},linearRampToValueAtTime(){},exponentialRampToValueAtTime(){},cancelScheduledValues(){},setTargetAtTime(){}};
        const clock={currentTime:5}, notes=[], kicks=[], gates=[];
        Synth.audioContext=clock;Synth.sidechainGain={gain:param};Synth.gateGain={gain:param};
        Synth.triggerKick=time=>kicks.push(time);
        TranceGate.scheduleStep=(index,time)=>gates.push({index,time});
        Voice.play=()=>notes.push(Voice.now());Voice.release=()=>{};
        try {
            Transport.clients.clear();
            $('kickToggle').checked=true;BeatClock.start();
            clock.currentTime+=.317;TranceGate.start();start();
            for(let i=0;clock.currentTime<65;i++) {
                clock.currentTime+=.02+(i*7%11)*.002;
                BeatClock.schedule();TranceGate.schedule();engine.schedule();
            }
            const step=Tempo.beatSec()/4, offset=time=>{const n=(time-kicks[0])/step;return Math.abs(n-Math.round(n))*step;};
            const kickError=Math.max(...kicks.map((time,i)=>Math.abs(time-kicks[0]-i*Tempo.beatSec())));
            return {notes,kicks,gates,noteError:Math.max(...notes.slice(1).map(offset)),gateError:Math.max(...gates.map(g=>offset(g.time))),kickError};
        } finally {
            stop();TranceGate.stop();BeatClock.stop();$('kickToggle').checked=false;
            Synth.audioContext=real.context;Synth.sidechainGain=real.side;Synth.gateGain=real.gateGain;
            Voice.play=real.play;Voice.release=real.release;Synth.triggerKick=real.kick;TranceGate.scheduleStep=real.gate;
            Transport.clients.clear();
        }
    };
    try {
        Tempo.set(138);
        let result=run(Arpeggiator,()=>{SynthState.arpeggiator.notes=['A3'];Arpeggiator.start();},()=>{SynthState.arpeggiator.notes=[];Arpeggiator.stop();});
        report(result.notes.length>500&&result.noteError<.001,`Arpeggiator stays on the kick's grid for a minute (worst ${(result.noteError*1000).toFixed(3)} ms)`);
        report(result.kickError<.001&&result.gateError<.001&&result.gates.every(g=>Math.abs((g.time-result.kicks[0])/(Tempo.beatSec()/4)%16-g.index)<.01||g.index===0),'Kick is steady and the gate counts its steps from the same beat');
        const pattern=Cthulhu.snapshot();Cthulhu.applyPattern('up');
        result=run(Cthulhu,()=>{SynthState.cthulhu.arp.heldNotes=['A3'];Cthulhu.startArp();},()=>{SynthState.cthulhu.arp.heldNotes=[];Cthulhu.stopArp();});
        report(result.notes.length>500&&result.noteError<.001,`Step sequencer stays on the kick's grid for a minute (worst ${(result.noteError*1000).toFixed(3)} ms)`);

        // Swing and strum: collect the queued events of single steps.
        const arp=SynthState.cthulhu.arp, step=Tempo.beatSec()/4;
        Object.assign(arp,{heldNotes:['A3','C4'],strum:0,queue:[]});
        arp.steps[0]={tones:[1],octave:0,velocity:1,gate:.85};
        Cthulhu.queueStep(0,10,10+step/2);
        const off=arp.queue.find(event=>event.type==='off');
        report(off.time<=10+step/2+1e-9,'A swung short step ends by the time the next note starts');
        Object.assign(arp,{strum:150,queue:[]});arp.steps[0].tones=[1,2];
        Cthulhu.queueStep(0,10,10+step);
        const ons=arp.queue.filter(event=>event.type==='on');
        report(ons.length===2&&ons.every(on=>arp.queue.some(event=>event.type==='off'&&event.on===on&&event.time>on.time)),'Every strummed note has its own ending');
        arp.queue=[];arp.heldNotes=[];Cthulhu.restore(pattern);

        clean();Studio.down('check',['A3'],.7);change('cthulhuEnable',true);Studio.up('check',true);
        report(!Object.keys(SynthState.activeVoices).length&&!arp.heldNotes.length,'Switching the sequencer on while holding a key leaves no stuck note');
        change('cthulhuEnable',false);clean();
        change('arpToggle',true);Studio.down('check',['A3'],.7);change('arpToggle',false);Studio.up('check',true);change('arpToggle',true);
        report(!SynthState.arpeggiator.notes.length&&!SynthState.arpeggiator.intervalId,'Switching the arpeggiator back on does not replay old notes');
        MIDIHandler.onMessage({data:[0x90,57,100]});MIDIHandler.onMessage({data:[0xB0,123,0]});
        report(!SynthState.arpeggiator.notes.length&&!SynthState.arpeggiator.intervalId&&!Object.keys(SynthState.activeVoices).length,'MIDI all-notes-off stops the arpeggiator');
        clean();

        const bpm=$('globalBpm'), typed=[];bpm.value='';
        for(const digit of '128'){bpm.value+=digit;bpm.dispatchEvent(new win.Event('input',{bubbles:true}));typed.push(bpm.value);}
        report(typed.join()==='1,12,128'&&Tempo.bpm===128,'A tempo can be typed digit by digit');
        ['kickToggle','sidechainToggle','gateToggle'].forEach(id=>change(id,true));
        $('octaveUp').click();$('octaveDown').click();
        report(['kickToggle','sidechainToggle','gateToggle'].every(id=>$(id).checked),'Changing octave keeps the rhythm running');
        clean();

        TuningSystem.resetToDefaultTuning();TuningSystem.divisions=12;
        report(Math.abs(TuningSystem.noteToFreq('C-1')-8.1758)<.001,'The lowest MIDI notes have a pitch');
        const tab=doc.querySelector('[data-tab]');
        tab.dispatchEvent(new win.KeyboardEvent('keydown',{key:'ArrowRight',code:'ArrowRight',bubbles:true,cancelable:true}));
        report(!Studio.sources.size,'Arrow keys on the tabs do not play notes');Studio.selectTab('sound');
        $('toolSmooth').click();
        report(WavetableEditor.currentTool==='draw','Smooth leaves the drawing tool selected');
        const frames=WavetableEditor.frames;WavetableEditor.frames=[frames[0]];
        report(WavetableEditor.generateWavetableMesh().positions.every(Number.isFinite),'A single-frame wavetable can be drawn in 3D');
        WavetableEditor.frames=frames;
        let answer='pending';Studio.ask('Check','OK').then(value=>{answer=value;});
        $('confirmDialog').dispatchEvent(new win.MouseEvent('click',{clientX:1,clientY:1,bubbles:true}));
        for(let i=0;i<20&&answer==='pending';i++)await wait(25);
        report(answer===false,'Clicking outside a confirmation counts as cancel');

        // Power restores level lost by stacking detuned voices; both new controls default to off.
        const strength=async extra=>{
            const ctx=new OfflineAudioContext(2,48000,48000);Synth.initAudioContext(ctx);SynthState.activeVoices={};SynthState.activeNotes.clear();
            Studio.selectPatch({id:'check',name:'Check',category:'Lead',description:'',settings:{__version:2,unison:8,detune:40,masterReverb:0,masterDelay:0,...extra}},false);
            Voice.play('A3',true,.5);const data=(await ctx.startRendering()).getChannelData(0);
            return Math.sqrt(data.reduce((sum,value)=>sum+value*value,0)/data.length);
        };
        const plain=await strength({}),unset=await strength({unisonPower:0,subLevel:0}),power=await strength({unisonPower:1}),sub=await strength({subLevel:.6});
        report(Math.abs(plain-unset)<1e-6&&power>plain*1.6&&sub>plain*1.2,'Power and Sub strengthen a sound, and saved patches without them are unchanged');

        // Fast playing: no press may go missing.
        const quick=async(name,tap)=>{
            const ctx=new OfflineAudioContext(2,48000,48000);Synth.initAudioContext(ctx);SynthState.activeVoices={};SynthState.activeNotes.clear();
            Studio.selectPatch(FACTORY_PATCHES.find(p=>p.name===name),false);
            Voice.atTime(.1,()=>Voice.play('A4',false,.8));Voice.atTime(.1+tap,()=>Voice.release('A4'));
            return (await ctx.startRendering()).getChannelData(0).reduce((peak,value)=>Math.max(peak,Math.abs(value)),0);
        };
        for(const name of ['Better Off Alone','Marimba','Colossus','Cloud Choir']){
            const held=await quick(name,.5),tapped=await quick(name,0);
            report(tapped>held*.2,`${name}: a tap shorter than one audio tick is heard (${(20*Math.log10(tapped/held)).toFixed(1)} dB)`);
        }
        {
            Synth.initAudioContext(new OfflineAudioContext(2,48000,48000));SynthState.activeVoices={};SynthState.activeNotes.clear();Studio.sources.clear();Studio.noteOwners.clear();
            const create=Voice.create;let heard=0;Voice.create=function(...args){heard++;return create.apply(this,args);};
            try{
                Studio.down('key:KeyQ',['C4']);Studio.down('key:Comma',['C4']);Studio.up('key:KeyQ');
                report(heard===2&&!!SynthState.activeVoices.C4,'Two keys that share a note both sound, and the second keeps it held');
                Studio.up('key:Comma');report(!SynthState.activeVoices.C4,'A shared note stops when its last key is released');
                heard=0;Studio.down('key:KeyW',['D4']);Studio.down('key:KeyW',['D4']);Studio.up('key:KeyW');
                report(heard===2&&!SynthState.activeVoices.D4,'A missed key-up does not swallow the next press');
            }finally{Voice.create=create;}
        }

        // Release at several points with and without cancelAndHoldAtTime.
        const env=()=>({start:.1,attack:.2,peak:.5,sustain:.2,tau:.05});
        let worst=0;
        for(const at of [.05,.2,.32,.6]) {
            const curves=[];
            for(const fallback of [false,true]) {
                const ctx=new OfflineAudioContext(1,48000,48000),source=ctx.createConstantSource(),gain=ctx.createGain(),e=env();
                gain.gain.value=0;gain.gain.setValueAtTime(0,.1);gain.gain.linearRampToValueAtTime(.5,.3);gain.gain.setTargetAtTime(.2,.3,.05);
                if(fallback)gain.gain.cancelAndHoldAtTime=undefined;
                Envelope.release(gain.gain,e,at,.05);
                source.connect(gain);gain.connect(ctx.destination);source.start();
                curves.push((await ctx.startRendering()).getChannelData(0));
            }
            for(let i=0;i<48000;i++)worst=Math.max(worst,Math.abs(curves[0][i]-curves[1][i]));
        }
        report(worst<.005,`Releases without cancelAndHoldAtTime match the native curve (worst ${worst.toFixed(4)})`);
    } finally {
        clean();Sustain.reset();Synth.audioContext=savedContext;Tempo.set(savedBpm);
    }
}
