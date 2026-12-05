import fs from 'node:fs';const [,, A, B]=process.argv;let any=false;
for(const f of fs.readdirSync(A)){const a=JSON.parse(fs.readFileSync(`${A}/${f}`));const b=JSON.parse(fs.readFileSync(`${B}/${f}`));
 const diffs=[];const walk=(x,y,p)=>{if(JSON.stringify(x)===JSON.stringify(y))return;if(x&&y&&typeof x==='object'&&typeof y==='object'){for(const k of new Set([...Object.keys(x),...Object.keys(y)]))walk(x[k],y[k],p+'.'+k);}else diffs.push(`${p}: ${JSON.stringify(x)} -> ${JSON.stringify(y)}`);};
 walk(a,b,'');if(diffs.length){any=true;console.log('## '+f);diffs.forEach(d=>console.log('  '+d.slice(0,400)));}}
if(!any)console.log('identical');
