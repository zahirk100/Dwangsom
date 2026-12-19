const token=location.hash.slice(1);
// Keep the bearer secret in memory only, not in history or analytics.
history.replaceState(null,'',location.pathname);
const status=document.getElementById('status'),form=document.getElementById('upload'),file=document.getElementById('bestand'),button=form.querySelector('button');
async function api(body){
  const res=await fetch('/api/marketing-briefcheck',{method:'POST',headers:{'Content-Type':'application/json'},cache:'no-store',body:JSON.stringify({token,...body})});
  const json=await res.json();
  if(!res.ok)throw Error(json.fout||'Probeer het later opnieuw.');
  return json;
}
let max=0;
try{const r=await api({actie:'controle'});max=r.maxBytes;form.hidden=false;status.textContent='Je link werkt.';}
catch(e){status.textContent=e.message+' Open de link uit WhatsApp opnieuw of vraag een nieuwe.';}
form.addEventListener('submit',async e=>{
  e.preventDefault();const f=file.files[0];if(!f)return;
  if(f.size>max){status.textContent='Dit bestand is te groot. Kies een kleinere versie of app ons.';return;}
  button.disabled=true;status.textContent='De brief wordt verstuurd…';
  try{
    const data=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result).split(',')[1]);reader.onerror=reject;reader.readAsDataURL(f);});
    await api({actie:'upload',data});form.reset();form.hidden=true;status.textContent='Bedankt! Je brief is ontvangen. Een medewerker kijkt hem na.';
  }catch(e){status.textContent=e.message||'Versturen lukt nu niet. Probeer opnieuw.';button.disabled=false;}
});
