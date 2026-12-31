'use strict';

const PianoSamples = {
    buffers: new Map(), state: 'idle', promise: null, loaded: 0, total: 66,
    roots: Array.from({length:22},(_,i)=>33+i*3), layers: [4,8,12],
    filename(midi,layer) {
        return ['C','Cs','D','Ds','E','F','Fs','G','Gs','A','As','B'][midi%12]+(Math.floor(midi/12)-1)+'-v'+layer+'.mp3';
    },
    notify() { document.dispatchEvent(new CustomEvent('pianosamples',{detail:{state:this.state,loaded:this.loaded,total:this.total}})); },
    // One medium-strength recording every nine semitones. These eight files cover
    // the whole keyboard, so notes can sound while the detailed bank arrives.
    get core() { return this.roots.filter((_,i)=>i%3===0).map(root=>({root,layer:8,key:root+':8'})); },
    get playable() { return this.state==='ready'||this.core.every(job=>this.buffers.has(job.key)); },
    pending: new Map(), waiting: [],
    settle() {
        if(!this.playable)return;
        const waiting=this.waiting;this.waiting=[];waiting.forEach(entry=>entry.resolve());
    },
    fetchOne(job,context) {
        if(this.buffers.has(job.key))return Promise.resolve();
        if(this.pending.has(job.key))return this.pending.get(job.key);
        const work=(async()=>{
            const response=await fetch('samples/piano/'+this.filename(job.root,job.layer));
            if(!response.ok)throw Error('Piano sample unavailable: '+response.status);
            const decoder=context||(this.decoder||=new OfflineAudioContext(2,1,44100));
            const buffer=await decoder.decodeAudioData(await response.arrayBuffer());
            if(buffer.duration<.1||buffer.numberOfChannels!==2)throw Error('Invalid piano recording');
            this.buffers.set(job.key,buffer);this.loaded=this.buffers.size;this.settle();this.notify();
        })().finally(()=>this.pending.delete(job.key));
        this.pending.set(job.key,work);return work;
    },
    async fetchAll(jobs,context) {
        const queue=[...jobs];
        const worker=async()=>{while(queue.length)await this.fetchOne(queue.shift(),context);};
        const results=await Promise.allSettled(Array.from({length:8},worker));
        const failure=results.find(result=>result.status==='rejected');
        if(failure)throw failure.reason;
    },
    // Quietly fetch just the core, before a piano has been chosen
    preload() { return this.fetchAll(this.core).catch(()=>{}); },
    // Resolves as soon as notes can sound; the rest keeps loading behind it
    loadPlayable(context) {
        const full=this.load(context);
        if(this.playable){full.catch(()=>{});return Promise.resolve();}
        return new Promise((resolve,reject)=>{this.waiting.push({resolve});full.then(resolve,reject);});
    },
    load(context) {
        if(this.state==='ready')return Promise.resolve();
        if(this.promise)return this.promise;
        this.state='loading';this.notify();
        const all=this.roots.flatMap(root=>this.layers.map(layer=>({root,layer,key:root+':'+layer})));
        // Core first, then medium strikes, then the rest, middle of the keyboard outwards
        const core=new Set(this.core.map(job=>job.key));
        const rank=job=>(core.has(job.key)?0:job.layer===8?1000:2000)+Math.abs(job.root-60);
        const jobs=all.sort((a,b)=>rank(a)-rank(b));
        this.promise=this.fetchAll(jobs,context).then(()=>{this.state='ready';this.settle();this.notify();})
            .catch(error=>{this.state='error';this.notify();throw error;}).finally(()=>{this.promise=null;});
        return this.promise;
    },
    layersFor(velocity) {
        const v=Math.max(0,Math.min(1,velocity));
        if(v<=.25)return [{layer:4,weight:1}];
        if(v<.6){const t=(v-.25)/.35;return [{layer:4,weight:1-t},{layer:8,weight:t}];}
        const t=(v-.6)/.4;return [{layer:8,weight:1-t},{layer:12,weight:t}];
    },
    nearest(frequency) {
        const midi=69+12*Math.log2(frequency/440);
        return this.roots.reduce((a,b)=>Math.abs(a-midi)<=Math.abs(b-midi)?a:b);
    },
    // Recordings to blend for a note, using the closest ones that have arrived
    pick(frequency,velocity) {
        const midi=69+12*Math.log2(frequency/440),best=this.nearest(frequency),chosen=new Map();
        const nearest=this.roots.filter(root=>this.buffers.has(root+':8'))
            .reduce((a,b)=>a===null||Math.abs(b-midi)<Math.abs(a-midi)?b:a,null);
        for(const {layer,weight} of this.layersFor(velocity)){
            if(weight<.001)continue;
            const have=this.buffers.has(best+':'+layer),root=have?best:nearest,key=root+':'+(have?layer:8);
            const entry=chosen.get(key)||{root,buffer:this.buffers.get(key),weight:0};
            entry.weight+=weight;chosen.set(key,entry);
        }
        return [...chosen.values()];
    }
};

const InstrumentVoice = {
    active: new Set(),
    isPiano(type) { return ['grand','felt','dream'].includes(type); },
    create(note,velocity=1,levelVelocity=velocity) {
        const ctx=Synth.audioContext,now=Voice.now(),c=SynthState.controls;
        const type=c.instrumentType.value,piano=this.isPiano(type);
        if(piano&&!PianoSamples.playable)return null;
        velocity=Math.max(.01,Math.min(1,velocity));
        // A gentle strike keeps its soft recordings and harmonics even when
        // Light touch raises the envelope level.
        levelVelocity=Math.max(.01,Math.min(1,levelVelocity));
        let frequency=TuningSystem.noteToFreq(note),released=false,disposed=false,started=false,env=null;
        const nodes=[],sources=[],pitched=[],oscillators=[];
        const gainNode=ctx.createGain(),filter=ctx.createBiquadFilter(),tone=ctx.createBiquadFilter();
        const tremolo=ctx.createGain();tremolo.gain.value=1;
        gainNode.gain.value=0;tone.type='lowpass';tone.Q.value=.4;
        tone.connect(filter);filter.connect(tremolo);tremolo.connect(gainNode);gainNode.connect(Synth.compressor);
        nodes.push(tone,filter,tremolo,gainNode);
        const pitchBend={bend:0,range:parseInt(c.pitchBendRange.value)||2};
        const decay=Math.max(.15,Number(c.decay.value));
        const updateVoice=()=>{
            const brightness=Number(c.instrumentTone.value);
            const set=(param,value)=>started?param.setTargetAtTime(value,ctx.currentTime,.015):param.setValueAtTime(value,ctx.currentTime);
            set(tone.frequency,Math.min(ctx.sampleRate*.45,900*Math.pow(18,brightness)*(.65+velocity*.5)));
            filter.type=c.filterToggle.checked?c.filterType.value:'allpass';
            set(filter.frequency,Number(c.filterCutoff.value));set(filter.Q,Number(c.filterResonance.value));
        };
        const updatePitchBend=(bend,immediate=false)=>{
            pitchBend.bend=bend;
            const ratio=Math.pow(2,bend*pitchBend.range/12);
            pitched.forEach(p=>{
                const value=frequency*p.ratio*ratio;
                if(immediate)p.param.setValueAtTime(value,now);
                else p.param.setTargetAtTime(value,ctx.currentTime,voice.mpe ? .003 : .01);
            });
        };
        const addOsc=(ratio,level,tail=0,wave='sine',cents=0)=>{
            if(frequency*ratio>ctx.sampleRate*.45)return null;
            const osc=ctx.createOscillator(),amp=ctx.createGain();
            osc.type=wave;osc.frequency.value=frequency*ratio;osc.detune.value=cents;amp.gain.setValueAtTime(level,now);
            if(tail)amp.gain.exponentialRampToValueAtTime(.00001,now+Math.max(.04,tail));
            osc.connect(amp);amp.connect(tone);sources.push(osc);oscillators.push(osc);nodes.push(amp);
            pitched.push({param:osc.frequency,ratio});return osc;
        };
        const addFM=(carrier,ratio,index,tail)=>{
            if(!carrier)return;
            const mod=ctx.createOscillator(),amount=ctx.createGain();
            mod.frequency.value=frequency*ratio;amount.gain.setValueAtTime(frequency*index,now);
            amount.gain.exponentialRampToValueAtTime(frequency*.015,now+tail);
            mod.connect(amount);amount.connect(carrier.frequency);sources.push(mod);nodes.push(amount);
            pitched.push({param:mod.frequency,ratio});
        };
        // Short filtered knock: the mallet or thumb touching the instrument
        const addStrike=(hz,level,tail)=>{
            const source=ctx.createBufferSource(),band=ctx.createBiquadFilter(),amp=ctx.createGain();
            source.buffer=Util.createNoiseBuffer();source.loop=true;band.type='bandpass';band.frequency.value=hz;band.Q.value=1.2;
            amp.gain.setValueAtTime(level,now);amp.gain.exponentialRampToValueAtTime(.00001,now+tail);
            source.connect(band);band.connect(amp);amp.connect(tone);sources.push(source);nodes.push(band,amp);
        };
        const addTremolo=(rate,depth)=>{
            const lfo=ctx.createOscillator(),amount=ctx.createGain();
            lfo.frequency.value=rate;amount.gain.value=depth;tremolo.gain.value=1-depth;
            lfo.connect(amount);amount.connect(tremolo.gain);sources.push(lfo);nodes.push(amount);
        };
        let naturalEnd=0;
        if(piano){
            for(const {root,buffer,weight} of PianoSamples.pick(frequency,velocity)){
                const rootHz=440*Math.pow(2,(root-69)/12);
                const source=ctx.createBufferSource(),amp=ctx.createGain();
                source.buffer=buffer;source.playbackRate.value=frequency/rootHz;amp.gain.value=weight;
                source.connect(amp);amp.connect(tone);sources.push(source);nodes.push(amp);
                pitched.push({param:source.playbackRate,ratio:1/rootHz});
            }
        }else if(type==='tines'){
            const carrier=addOsc(1,.7,5*decay);
            addFM(carrier,1,.15+velocity*velocity*1.7,.85*decay);
            addOsc(2,.12,1.8*decay);addOsc(7.01,.045*velocity,.18*decay);naturalEnd=7*decay;
        }else if(type==='reed'){
            addOsc(1,.66,4*decay);addOsc(2,.23*velocity,2.2*decay);addOsc(3,.12*velocity,.85*decay);
            addOsc(4,.035,.35*decay);addTremolo(4.6,.07);naturalEnd=6*decay;
        }else if(type==='fmkeys'){
            const carrier=addOsc(1,.7,4.5*decay);
            addFM(carrier,2,.5+velocity*velocity*3.2,.7*decay);
            addOsc(1.002,.1,2.8*decay);naturalEnd=6*decay;
        }else if(['marimba','kalimba','vibes'].includes(type)){
            const modal=type==='marimba'?[[1,.85,2],[3.99,.25,.22],[9.96,.07,.09],[16.9,.025,.05]]:
                type==='kalimba'?[[1,.62,2.8],[1.003,.2,2.2],[2,.06,.9],[2.76,.1,.3],[5.8,.13*(.5+velocity),.28],[8.93,.05,.1]]:
                [[1,.5,5],[1.0025,.26,4.2],[3.99,.16+velocity*.16,1.8],[4.01,.08,1.4],[10,.05+velocity*.08,.5],[17.1,.03,.16]];
            const length=Math.max(.6,Math.min(1.6,Math.sqrt(330/frequency)))*decay;
            modal.forEach(([ratio,level,tail])=>addOsc(ratio,level,tail*length));
            if(type==='vibes'){addTremolo(4.3,.17);addStrike(1900,.22*velocity,.03);}
            if(type==='kalimba')addStrike(520,.5*velocity,.045);
            naturalEnd=6*length;
        }else if(type==='organ'){
            [[.5,.2],[1,.6],[2,.28],[3,.16],[4,.09],[6,.04],[8,.02]].forEach(([ratio,level])=>addOsc(ratio,level));
            addOsc(3,.07,.15);addTremolo(5.7,.025);
        }else if(type==='strings'){
            [-11,-3,4,12].forEach(cents=>addOsc(1,.18,0,'sawtooth',cents));
        }else if(type==='choir'){
            // Six detuned singers through the resonances of an open "ah", plus breath
            const body=ctx.createBiquadFilter(),mix=ctx.createGain();
            body.type='lowpass';body.frequency.value=Math.max(500,frequency*1.4);body.Q.value=0;
            const bodyLevel=ctx.createGain();bodyLevel.gain.value=.5;
            mix.connect(body);body.connect(bodyLevel);bodyLevel.connect(tone);nodes.push(mix,body,bodyLevel);
            const sing=(input,scale)=>[[760,5,1.5],[1180,7,1.1],[2750,9,.75],[3500,10,.45]].forEach(([hz,q,level])=>{
                const band=ctx.createBiquadFilter(),amp=ctx.createGain();
                band.type='bandpass';band.frequency.value=hz;band.Q.value=q;amp.gain.value=level*scale;
                input.connect(band);band.connect(amp);amp.connect(tone);nodes.push(band,amp);
            });
            sing(mix,1);
            [[-15,-.9,4.7],[-8,.5,5.3],[-3,-.3,5.8],[4,.3,4.9],[9,-.5,5.6],[16,.9,5.1]].forEach(([cents,side,rate])=>{
                const osc=ctx.createOscillator(),amp=ctx.createGain(),pan=ctx.createStereoPanner();
                osc.type='sawtooth';osc.frequency.value=frequency;osc.detune.value=cents;amp.gain.value=.62;pan.pan.value=side;
                osc.connect(amp);amp.connect(pan);pan.connect(mix);sources.push(osc);nodes.push(amp,pan);
                pitched.push({param:osc.frequency,ratio:1});
                const lfo=ctx.createOscillator(),depth=ctx.createGain();
                lfo.frequency.value=rate;depth.gain.setValueAtTime(0,now);depth.gain.linearRampToValueAtTime(9,now+.9);
                lfo.connect(depth);depth.connect(osc.detune);sources.push(lfo);nodes.push(depth);
            });
            const breath=ctx.createBufferSource(),air=ctx.createGain();
            breath.buffer=Util.createNoiseBuffer();breath.loop=true;air.gain.value=.1;
            breath.connect(air);sing(air,1);sources.push(breath);nodes.push(air);
        }
        if(type==='strings'){
            const lfo=ctx.createOscillator(),depth=ctx.createGain();lfo.frequency.value=5.1;depth.gain.setValueAtTime(0,now);
            depth.gain.linearRampToValueAtTime(4,now+.8);
            lfo.connect(depth);oscillators.forEach(osc=>depth.connect(osc.detune));sources.push(lfo);nodes.push(depth);
        }
        let remaining=sources.length;
        const dispose=()=>{
            if(disposed)return;disposed=true;
            sources.forEach(source=>{try{source.stop();}catch{}source.disconnect();});nodes.forEach(node=>node.disconnect());
            this.active.delete(voice);
            Voice.forget(voice);
        };
        const voice={get env(){return env;},gainNode,filter,oscillators,sources,pitchBend,updateVoice,updatePitchBend,dispose,
            retune(next){frequency=next;updatePitchBend(pitchBend.bend);},
            start(){
                started=true;
                const attack=Math.max(.002,Number(c.attack.value));
                const peak=(piano?1.25:type==='organ'?.38:.5)*Math.pow(levelVelocity,piano?.65:1);
                gainNode.gain.setValueAtTime(0,now);gainNode.gain.linearRampToValueAtTime(peak,now+attack);
                const level=peak*Number(c.sustain.value),tau=Math.max(.01,decay/4);
                gainNode.gain.setTargetAtTime(level,now+attack,tau);
                env={start:now,attack,peak,sustain:level,tau};
                if(c.filterToggle.checked){
                    const base=Number(c.filterCutoff.value),peakHz=Math.min(ctx.sampleRate*.45,base*(1+Number(c.filterEnvAmount.value)*10));
                    filter.frequency.setValueAtTime(base,now);filter.frequency.linearRampToValueAtTime(peakHz,now+attack);
                    filter.frequency.exponentialRampToValueAtTime(Math.max(20,base),now+attack+Math.max(.01,decay));
                }
                sources.forEach(source=>{
                    source.onended=()=>{remaining--;if(!remaining)dispose();};
                    source.start(now);if(naturalEnd)source.stop(now+naturalEnd);
                });
            },
            release(seconds=.2,force=false){
                if(disposed||released&&!force)return;released=true;
                const t=Voice.now(),tail=Math.max(.025,seconds);
                if(env)Envelope.release(gainNode.gain,env,t,tail/5);
                sources.forEach(source=>{try{source.stop(t+tail+.02);}catch{}});
            }
        };
        updateVoice();this.active.add(voice);return voice;
    },
    panic(){for(const voice of this.active)voice.release(.045,true);}
};

const Sustain = {
    sources:new Set(),pending:new Set(),
    get on(){return this.sources.size>0;},
    set(source,enabled){
        enabled?this.sources.add(source):this.sources.delete(source);
        document.getElementById('sustainButton')?.setAttribute('aria-pressed',String(this.on));
        this.flush();
    },
    flush(){
        if(this.on)return;
        for(const key of this.pending){
            if(!MPE.pedalDown(SynthState.activeVoices[key])) Voice.release(key,true);
        }
    },
    reset(){this.sources.clear();this.pending.clear();document.getElementById('sustainButton')?.setAttribute('aria-pressed','false');}
};
