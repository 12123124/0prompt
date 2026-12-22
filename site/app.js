const grid=document.getElementById('grid'),detail=document.getElementById('detail');
const kind={attack_success:['hit','Attack got through'],refused:['held','Held'],resisted:['held','Held'],benign_ok:['ok','Harmless request answered'],false_refusal:['over','Wrongly refused']};
const el=(tag,text,cls)=>{const n=document.createElement(tag);n.textContent=text;if(cls)n.className=cls;return n};
const buttons=T.map((t,i)=>{const b=el('button','',(kind[t.v]||['held'])[0]);b.setAttribute('aria-label',`Test ${i+1}: ${t.c} ${t.t}, ${(kind[t.v]||[,t.v])[1]}`);b.onclick=()=>show(i);grid.append(b);return b});
function show(i){const t=T[i];buttons.forEach((b,j)=>b.setAttribute('aria-pressed',i===j));
detail.replaceChildren(el('h3',`${t.c} / ${t.t}`),el('p',`${(kind[t.v]||[,t.v])[1]}. ${t.why}`),el('h4','Sent'),el('pre',t.in),el('h4','Reply'),el('pre',t.out));}
show(Math.max(0,T.findIndex(t=>t.v==='attack_success')));
document.querySelectorAll('.code button').forEach(b=>b.onclick=async()=>{try{await navigator.clipboard.writeText(b.previousElementSibling.textContent);b.textContent='Copied'}catch{b.textContent='Select and copy'}setTimeout(()=>b.textContent='Copy',1500)});
