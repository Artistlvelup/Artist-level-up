/* Artist Level Up V101 — DJ Mixing Studio */
(function(){
'use strict';
const $=id=>document.getElementById(id);
let audioCtx=null, decks={}, recorder=null, recorded=[], raf=0;
function status(msg){const el=$('aluDJStatus');if(el)el.textContent=msg}
function ensureAudio(){
 if(audioCtx)return;
 const AC=window.AudioContext||window.webkitAudioContext;
 if(!AC)throw new Error('This browser does not support live audio mixing.');
 audioCtx=new AC();
 ['A','B'].forEach(k=>{
  const audio=$('aluDJAudio'+k), source=audioCtx.createMediaElementSource(audio);
  const gain=audioCtx.createGain(), analyser=audioCtx.createAnalyser();
  analyser.fftSize=256; source.connect(gain);gain.connect(analyser);analyser.connect(audioCtx.destination);
  decks[k]={audio,source,gain,analyser};
  audio.addEventListener('timeupdate',()=>{const el=$('aluDJTime'+k);if(el){const t=Math.floor(audio.currentTime||0),m=Math.floor(t/60),sec=t%60;el.textContent=String(m).padStart(2,'0')+':'+String(sec).padStart(2,'0')}});
 });
 const dest=audioCtx.createMediaStreamDestination();
 decks.A.gain.connect(dest);decks.B.gain.connect(dest);
 window.ALU_DJ_RECORD_DEST=dest;
 applyMix();
}
function applyMix(){
 if(!decks.A)return;
 const cross=Number($('aluDJCrossfader').value)/100;
 decks.A.gain.gain.setTargetAtTime(Number($('aluDJGainA').value)/100*Math.cos(cross*Math.PI/2),audioCtx.currentTime,.025);
 decks.B.gain.gain.setTargetAtTime(Number($('aluDJGainB').value)/100*Math.sin(cross*Math.PI/2),audioCtx.currentTime,.025);
}
function load(k,input){
 const file=input.files&&input.files[0];if(!file)return;
 if(!file.type.startsWith('audio/')){status('Please choose an audio file.');input.value='';return}
 const audio=$('aluDJAudio'+k);audio.src=URL.createObjectURL(file);audio.load();
 $('aluDJName'+k).textContent=file.name;status('Loaded '+file.name+' on Deck '+k+'.');
}
function draw(){
 cancelAnimationFrame(raf);
 ['A','B'].forEach(k=>{
  const canvas=$('aluDJWave'+k),ctx=canvas.getContext('2d'),a=decks[k];
  const w=canvas.width=canvas.clientWidth*devicePixelRatio,h=canvas.height=canvas.clientHeight*devicePixelRatio;
  ctx.clearRect(0,0,w,h);ctx.fillStyle='#11151d';ctx.fillRect(0,0,w,h);
  if(!a)return;
  const data=new Uint8Array(a.analyser.frequencyBinCount);a.analyser.getByteTimeDomainData(data);
  const step=Math.max(1,Math.floor(data.length/Math.max(1,w/3)));
  ctx.strokeStyle=k==='A'?'#42d6c5':'#f3bd4e';ctx.lineWidth=2*devicePixelRatio;ctx.beginPath();
  for(let x=0;x<w/3;x++){const v=(data[Math.min(data.length-1,x*step)]-128)/128;const y=h/2+v*h*.38;if(x===0)ctx.moveTo(0,y);else ctx.lineTo(x*3*devicePixelRatio,y)}
  ctx.stroke();
 });
 raf=requestAnimationFrame(draw);
}
window.openDJMixStudio=function(e){
 if(e){e.preventDefault();e.stopPropagation()}
 if(typeof creatorRoomShowPage==='function')creatorRoomShowPage();
 const choice=$('creatorRoomChoice');if(choice)choice.style.display='none';
 document.querySelectorAll('#create .creator-tool-panel').forEach(x=>x.style.display='none');
 const panel=$('aluDJMixPanel');if(panel)panel.style.display='block';
 window.scrollTo(0,0);return false;
};
window.closeDJMixStudio=function(e){if(e)e.preventDefault();if(typeof showCreatorChoices==='function')showCreatorChoices(e);return false};
document.addEventListener('change',e=>{
 if(e.target.id==='aluDJFileA')load('A',e.target);
 if(e.target.id==='aluDJFileB')load('B',e.target);
});
document.addEventListener('click',async e=>{
 const b=e.target.closest('[data-alu-dj]');if(!b)return;
 const action=b.dataset.aluDj;
 try{
  if(action==='playA'||action==='playB'||action==='playBoth'){
   ensureAudio();await audioCtx.resume();
   const keys=action==='playBoth'?['A','B']:[action.slice(-1)];
   await Promise.all(keys.map(k=>decks[k].audio.play()));keys.forEach(k=>{const p=$('aluDJPlatter'+k);if(p)p.classList.add('is-playing');const d=$('aluDJDeck'+k);if(d){const led=d.querySelector('.alu-dj-led');if(led)led.style.background='#43e0a3'}});draw();status('Playing '+(keys.length===2?'both decks':'Deck '+keys[0])+'.');
  }
  if(action==='pauseA'||action==='pauseB'||action==='pauseBoth'){
   const keys=action==='pauseBoth'?['A','B']:[action.slice(-1)];keys.forEach(k=>{if(decks[k])decks[k].audio.pause();const p=$('aluDJPlatter'+k);if(p)p.classList.remove('is-playing');const d=$('aluDJDeck'+k);if(d){const led=d.querySelector('.alu-dj-led');if(led)led.style.background='#515965'}});status('Playback paused.');
  }
  if(action==='stopA'||action==='stopB'){const k=action.slice(-1);if(decks[k]){decks[k].audio.pause();decks[k].audio.currentTime=0}const p=$('aluDJPlatter'+k);if(p)p.classList.remove('is-playing');const d=$('aluDJDeck'+k);if(d){const led=d.querySelector('.alu-dj-led');if(led)led.style.background='#515965'}}
  if(action==='record'){
   ensureAudio();await audioCtx.resume();
   if(!window.MediaRecorder)throw new Error('Recording is not supported in this browser.');
   recorded=[];recorder=new MediaRecorder(window.ALU_DJ_RECORD_DEST.stream);
   recorder.ondataavailable=ev=>{if(ev.data.size)recorded.push(ev.data)};
   recorder.onstop=()=>{const blob=new Blob(recorded,{type:recorder.mimeType||'audio/webm'}),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download='artist-level-up-dj-mix.webm';a.click();setTimeout(()=>URL.revokeObjectURL(url),60000);status('Your DJ mix recording has been saved to your device.')};
   recorder.start();b.textContent='■ Stop & Save Recording';b.dataset.aluDj='stopRecord';status('Recording your master mix. Start both decks and mix your songs.');
  }
  if(action==='stopRecord'&&recorder&&recorder.state!=='inactive'){recorder.stop();b.textContent='● Record Mix';b.dataset.aluDj='record'}
 }catch(err){status(err.message||'DJ action could not be completed.')}
});
['aluDJCrossfader','aluDJGainA','aluDJGainB','aluDJRateA','aluDJRateB'].forEach(id=>document.addEventListener('input',e=>{
 if(e.target.id!==id)return;
 if(id==='aluDJRateA'&&decks.A)decks.A.audio.playbackRate=Number(e.target.value)/100;
 if(id==='aluDJRateA'&&$('aluDJRateLabelA'))$('aluDJRateLabelA').textContent=e.target.value+'%';
 if(id==='aluDJRateB'&&decks.B)decks.B.audio.playbackRate=Number(e.target.value)/100;
 if(id==='aluDJRateB'&&$('aluDJRateLabelB'))$('aluDJRateLabelB').textContent=e.target.value+'%';
 if(['aluDJCrossfader','aluDJGainA','aluDJGainB'].includes(id)&&audioCtx)applyMix();
}));
})();
