import React from 'react'
import { clinicName } from '../clinicName'
import { referralTreatmentEntries } from '../referralTreatment'
import { addDays, ageFrom, branchMaster, caseInfo, recordedDoseScheduledDate } from '../data'
import { BrandLogo } from '../components'
import { complaintPoints } from '../bodySite'
import { complaintRegionsOf, complaintRegionText } from '../complaintRegions'
const bodyMap='/arc-male-body-map.jpg'

const Box=({on})=><i className={'arc-box'+(on?' on':'')} aria-hidden="true">{on&&<svg viewBox="0 0 12 12" focusable="false"><path d="M2 6.2 4.7 8.8 10 3.2"/></svg>}</i>
const YN=({v})=><span className="arc-yn"><Box on={v===true}/> Y <Box on={v===false}/> N</span>
const slash=(d,full)=>{if(!d)return '';const [y,m,da]=d.slice(0,10).split('-');return m+' / '+da+' / '+(full?y:y.slice(2))}
const paperDays=[
 {day:'D0',title:'DAY 0',given:'Anti - Rabies day 0 given',next:'Day 3',idOpts:true},
 {day:'D3',title:'DAY 3',given:'Anti - Rabies day 3 given',next:'Day 7',idOpts:true},
 {day:'D7',title:'DAY 7',given:'Anti - Rabies day 7 given',next:'Day 21/28',idOpts:true},
 {day:'D14',title:'DAY 14',given:'Anti - Rabies day 14 given',next:'',idOpts:false},
 {day:'D28',title:'DAY 21/28',given:'Anti - Rabies day 21/28 given',next:'',idOpts:true}
]

function ClearPrintSignature({src, className, alt, strengthen = false}){
 const [prepared,setPrepared]=React.useState(src)
 React.useEffect(()=>{
  let cancelled=false
  const img=new Image()
  img.onload=()=>{
   try{
    const w=img.naturalWidth,h=img.naturalHeight,canvas=document.createElement('canvas')
    canvas.width=w;canvas.height=h
    const ctx=canvas.getContext('2d',{willReadFrequently:true})
    ctx.drawImage(img,0,0)
    const frame=ctx.getImageData(0,0,w,h),p=frame.data
    let minX=w,minY=h,maxX=-1,maxY=-1
    for(let y=0;y<h;y++)for(let x=0;x<w;x++){
     const i=(y*w+x)*4,alpha=p[i+3],light=(p[i]*0.299+p[i+1]*0.587+p[i+2]*0.114)
     const ink=Math.round(alpha*Math.max(0,Math.min(1,(245-light)/100)))
     p[i]=0;p[i+1]=0;p[i+2]=0;p[i+3]=ink
     if(ink>20){minX=Math.min(minX,x);maxX=Math.max(maxX,x);minY=Math.min(minY,y);maxY=Math.max(maxY,y)}
    }
    if(maxX<0)return
    ctx.putImageData(frame,0,0)
    const pad=Math.max(2,Math.ceil(Math.max(maxX-minX,maxY-minY)*0.03)),sx=Math.max(0,minX-pad),sy=Math.max(0,minY-pad),sw=Math.min(w-sx,maxX-sx+1+pad),sh=Math.min(h-sy,maxY-sy+1+pad)
    const out=document.createElement('canvas');out.width=sw;out.height=sh
    out.getContext('2d').drawImage(canvas,sx,sy,sw,sh,0,0,sw,sh)
    if(strengthen){
     const scale=360/Math.max(sw,sh),w2=Math.max(1,Math.round(sw*scale)),h2=Math.max(1,Math.round(sh*scale))
     const base=document.createElement('canvas');base.width=w2;base.height=h2;base.getContext('2d').drawImage(out,0,0,w2,h2)
     const bold=document.createElement('canvas');bold.width=w2+8;bold.height=h2+8
     const radius=strengthen==='soft'?1:3
     const bctx=bold.getContext('2d');for(let dy=-radius;dy<=radius;dy++)for(let dx=-radius;dx<=radius;dx++)if(dx*dx+dy*dy<=radius*radius)bctx.drawImage(base,4+dx,4+dy)
     if(!cancelled)setPrepared(bold.toDataURL('image/png'))
    }else if(!cancelled)setPrepared(out.toDataURL('image/png'))
   }catch{if(!cancelled)setPrepared(src)}
  }
  img.src=src
  return ()=>{cancelled=true}
 },[src,strengthen])
 return <img className={className} src={prepared} alt={alt||''}/>
}

function DoseBlock({row,g,booster,scheduled}){
 const two=/2 sites/i.test(g?.dose||''),four=/4 sites/i.test(g?.dose||''),one=/1 site/i.test(g?.dose||''),im=/IM/i.test(g?.dose||'')
 const alive=g?.animalStatus==='Alive',lost=g?.animalStatus==='Lost/Stray',dead=g?.animalStatus==='Dead'
 const next=row.next?(g?.advised?g.advised.replace(/^Advised to come back:\s*/i,'').replace(/\s*·\s*.*$/,''):row.next):''
 return <div className="arc-dose">
  <div className="arc-dose-meta">
   <span className="arc-dose-label">Date/Time</span>
   <b className="arc-dose-date">{scheduled?slash(scheduled).replaceAll(' ',''):'__/__/26'}</b>
   <small className="arc-dose-time">{g?.externalFacility?'Time not reported':g?.time||'__:__'}</small>
   <span className="arc-dose-label arc-vaccinator-label">{g?.externalFacility?'Another facility':g&&!g.signature?'Vaccinator · signature pending':'Vaccinator'}</span>
   <span className="arc-vaccinator-signed">{g?.signature&&<ClearPrintSignature src={g.signature} className="arc-vaccinator-signature" alt="Vaccinator signature" strengthen/>}<em className="arc-vaccinator-name">{g?.externalFacility?(g.externalFacility+' · patient-reported'):(g?.vaccinator||'__________')}</em></span>
  </div>
  <div className="arc-dose-body">
   <div className="arc-dose-heading"><strong>{row.title}</strong><strong>L / R</strong></div>
   <label className="arc-dose-given"><Box on={!!g}/> {row.given}</label>
   <div className={'arc-dose-options'+(row.idOpts?'':' im-only')}>
    {row.idOpts&&<label><Box on={two}/> 0.1 ml x 2 sites ID</label>}{booster&&row.day==='D0'&&<label><Box on={four}/> 0.1 ml x 4 sites ID</label>}
    <label className="arc-im-option"><Box on={im}/> 1 vial IM</label>
    {row.idOpts&&<label><Box on={one}/> 0.1 ml x 1 site ID</label>}
   </div>
   {four?<span className="arc-dose-advice">Booster complete</span>:row.next&&<label className="arc-dose-advice"><Box on={!!g&&!!next}/> Advised to come back for {next}</label>}
   <div className="arc-animal-status"><label><Box on={alive}/> ALIVE</label><label><Box on={lost}/> LOST/STRAY</label><label><Box on={dead}/> DEAD</label></div>
  </div>
 </div>
}

export function printAdmission(){
 const packet=document.querySelector('.admission-print-only .admission-sheet')||document.querySelector('.admission-sheet')
 if(!packet)return
 const host=document.createElement('div')
 host.className='rer-print-host admission-print-host'
 host.appendChild(packet.cloneNode(true))
 document.body.appendChild(host)
 const root=document.documentElement
 root.classList.add('print-admission','print-rer')
 const clear=()=>{root.classList.remove('print-admission','print-rer');host.remove();window.removeEventListener('afterprint',clear)}
 window.addEventListener('afterprint',clear)
 window.setTimeout(clear,120000)
 window.setTimeout(()=>window.print(),40)
}
export const printRer=printAdmission

const animalMark=(n,key)=>{
 const a=String(n?.animal||'').toLowerCase().replace(/\s+/g,' ')
 if(key==='alive')return a==='alive'
 if(key==='stray')return a.includes('stray')||a.includes('unknown')
 if(key==='weak')return a==='weak'
 if(key==='dead')return a==='dead'
 if(key==='missing')return a==='missing'||a.includes('lost')
 if(key==='behavior')return a.includes('behavior')||a.includes('behaviour')
 return false
}

const soapNum=v=>String(v||'').replace(/^Day\s+/i,'')

function FittedSignature({src, alt, className}){
 const [fitted,setFitted]=React.useState(src)
 React.useEffect(()=>{
  if(!src){setFitted('');return}
  let cancel=false
  const image=new Image()
  image.onload=()=>{
   const w=image.naturalWidth,h=image.naturalHeight
   if(!w||!h)return
   const canvas=document.createElement('canvas')
   canvas.width=w
   canvas.height=h
   const ctx=canvas.getContext('2d',{willReadFrequently:true})
   ctx.drawImage(image,0,0)
   let pixels
   try{pixels=ctx.getImageData(0,0,w,h).data}catch{return}
   let minX=w,minY=h,maxX=-1,maxY=-1
   for(let y=0;y<h;y++){
    for(let x=0;x<w;x++){
     if(pixels[(y*w+x)*4+3]>20){
      if(x<minX)minX=x
      if(y<minY)minY=y
      if(x>maxX)maxX=x
      if(y>maxY)maxY=y
     }
    }
   }
   if(maxX<0)return
   const pad=Math.max(6,Math.round(Math.max(maxX-minX,maxY-minY)*0.12))
   const sx=Math.max(0,minX-pad),sy=Math.max(0,minY-pad)
   const sw=Math.min(w-sx,maxX-sx+1+pad),sh=Math.min(h-sy,maxY-sy+1+pad)
   const out=document.createElement('canvas')
   out.width=sw
   out.height=sh
   out.getContext('2d').drawImage(canvas,sx,sy,sw,sh,0,0,sw,sh)
   if(!cancel)setFitted(out.toDataURL('image/png'))
  }
  image.src=src
  return ()=>{cancel=true}
 },[src])
 if(!fitted)return null
 return <img src={fitted} alt={alt} className={className}/>
}

function SoapPaperBlock({n}){
 const s=n?.s||{},o=n?.o||{},a=n?.a||{},p=n?.p||{}
 return <div className="soap-paper-block">
  <div className="soap-paper-date">DATE: <u>{n?slash(n.date,true):''}</u></div>
  <b className="soap-l soap-l-s">S</b>
  <div className="soap-paper-s">
   <div className="soap-paper-col">
    <label><Box on={!!s.fever}/> fever</label>
    <label><Box on={!!s.rashes}/> rashes</label>
    <label><Box on={!!s.numbness}/> numbness at the wound site</label>
    <label><Box on={!!s.headaches}/> headaches</label>
    <label><Box on={!!s.others}/> others <u>{s.others||''}</u></label>
   </div>
   <div className="soap-paper-animal">
    <strong>status of biting animal</strong>
    <div className="soap-paper-animal-grid">
     <label><Box on={animalMark(n,'alive')}/> alive</label>
     <label><Box on={animalMark(n,'stray')}/> unknown / stray</label>
     <label><Box on={animalMark(n,'weak')}/> weak</label>
     <label><Box on={animalMark(n,'dead')}/> DEAD</label>
     <label><Box on={animalMark(n,'missing')}/> missing</label>
     <label><Box on={animalMark(n,'behavior')}/> change in behavior</label>
    </div>
   </div>
  </div>
  <div className={'soap-paper-sign'+(n?.signature?' has-signature':'')}>
   <div className="soap-signature-space">{n?.signature&&<ClearPrintSignature src={n.signature} alt="Progress note signature" className="soap-signature-overlay" strengthen="soft"/>}</div>
   <em>{n?.staff||''}</em>
   <span>NAME & SIGNATURE</span>
  </div>
  <b className="soap-l soap-l-o">O</b>
  <div className="soap-paper-o">
   <div className="soap-paper-col">
    <label><Box on={!!o.temp}/> body temperature <u>{o.temp||''}</u></label>
    <label><Box on={!!o.bp||!!o.hr}/> BP <u>{o.bp||''}</u> / HR <u>{o.hr||''}</u></label>
    <label><Box on={!!o.weakness}/> general weakness</label>
   </div>
   <div className="soap-paper-col">
    <label><Box on={!!o.hydrophobia}/> hydrophobia</label>
    <label><Box on={!!o.aerophobia}/> aerophobia</label>
    <label><Box on={!!o.photophobia}/> photophobia</label>
   </div>
   <div className="soap-paper-col">
    <label><Box on={!!o.rashes}/> rashes</label>
    <label><Box on={!!o.others}/> others <u>{o.others||''}</u></label>
   </div>
  </div>
  <b className="soap-l soap-l-a">A</b>
  <div className="soap-paper-a">
   <div className="soap-paper-col">
    <label><Box on={!!a.spBite}/> s/p animal bite</label>
    <label><Box on={!!a.healed}/> healed wound secondary to animal bite</label>
   </div>
   <label><Box on={!!a.others}/> others <u>{a.others||''}</u></label>
  </div>
  <b className="soap-l soap-l-p">P</b>
  <div className="soap-paper-p">
   <div className="soap-paper-col">
    <label><Box on={!!p.day}/> give day <u>{soapNum(p.day)}</u> of anti rabies vaccine</label>
    <label><Box on={!!p.erig}/> give ERIG</label>
    <label><Box on={!!p.returnDay}/> to come back on DAY <u>{soapNum(p.returnDay)}</u></label>
   </div>
   <div className="soap-paper-col">
    <label><Box on={!!p.observe}/> cont. observation of biting animal</label>
    <label><Box on={!!p.others}/> others <u>{p.others||''}</u></label>
   </div>
  </div>
 </div>
}

function soapPages(notes){
 const rows=notes.length?notes:[null]
 const pages=[]
 for(let i=0;i<rows.length;i+=4){
  const slice=rows.slice(i,i+4)
  while(slice.length<4)slice.push(null)
  pages.push(slice)
 }
 return pages
}

export function AdmissionSheet({e,p,notes=[],doses=[]}){
 const visitNotes=(notes||[]).filter(n=>!n.voidedAt&&(!n.encounterId||n.encounterId===e.id)).slice().sort((a,b)=>String(a.date).localeCompare(String(b.date))||String(a.id).localeCompare(String(b.id)))
 return <div className="admission-sheet">
  <RerSheet e={e} p={p} doses={doses}/>
  {soapPages(visitNotes).map((page,i)=>
   <section className="admission-page admission-back" key={i}>
    <div className="soap-paper">
     <header className="soap-paper-head"><h2>PROGRESS NOTES</h2></header>
     {page.map((n,k)=><SoapPaperBlock key={(n&&n.id)||('blank-'+k)} n={n}/>)}
    </div>
   </section>
  )}
 </div>
}

function paperPlace(br){
 if(!br||br.name==='Guimba')return 'SARANAY DISTRICT, GUIMBA, NUEVA ECIJA'
 const tail=(br.address||'').split(',').map(s=>s.trim()).filter(Boolean).slice(-2).join(', ')
 return (tail||br.name+', Nueva Ecija').toUpperCase()
}

export function RerSheet({e,p,doses}){
 const info=caseInfo(e,doses)
 const br=branchMaster.find(b=>b.name===e.branch)||branchMaster[0]
 const h=e.history||{},pr=e.progress||{},ttEntries=referralTreatmentEntries('tt',e),erigEntries=referralTreatmentEntries('erig',e)
 const st=info.status,points=complaintPoints(e), regions=complaintRegionsOf(e)
 return <div className="rer-sheet arc-form">
  <header className="arc-form-head">
   <span className="arc-form-logo"><BrandLogo branch={e.branch}/></span>
   <div className="arc-form-title">
    <h1>{clinicName(e.branch,'ARC ANIMAL BITE CENTER')}</h1>
    <p>{paperPlace(br)}</p>
    <small>Mobile No: {(br.contact||'09469451531').replace(/\s/g,'')} / EMAIL ADDRESS arcantirabisclinic@gmail.com</small>
   </div>
   {p.photo?<span className="arc-patient-photo"><img src={p.photo} alt="Patient photo"/></span>:<span aria-hidden="true"/>}
  </header>

  <div className="arc-id">
   <div className="arc-id-line arc-name-line"><span>Name:</span><b className="arc-name-value">{p.name||''}</b><span className="arc-name-registry">Registry NO. <b>{e.registry||'2026-0000'}</b></span></div>
   {(e.originRegistry||e.receivingRegistry)&&<div className="arc-registry-trace">{e.originRegistry&&<span>Origin {e.originRegistry}</span>}{e.receivingRegistry&&<span>Receiving {e.receivingRegistry}</span>}</div>}
   <div className="arc-id-line"><span>Birthday:</span><b>{slash(p.birthday,true)}</b><span>Age:</span><b>{ageFrom(p.birthday)||p.age||''}</b><span>Gender:</span><b>{p.sex||''}</b><span>Cellphone No.:</span><b>{p.contact||''}</b></div>
   <div className="arc-id-line"><span>Address:</span><b className="grow">{p.address||''}</b></div>
   <div className="arc-id-line"><span>Name of Mother/Father/Guardian:</span><b className="grow">{p.guardian||''}</b>
    <span className="arc-flags"><label><Box on={!!p.senior}/> Senior</label><label><Box on={!!p.pwd}/> PWD</label><label><Box on={!!p.vetmed}/> Vetmed</label><label><Box on={!!p.philhealth}/> PHILHEALTH</label></span>
   </div>
  </div>

  <div className="arc-main">
   <div className="arc-left">
    <div className="arc-block">
     <h3>VACCINE:</h3>
     <label><Box on={e.vaccine==='PCEC'}/> PCEC</label>
     <label><Box on={e.vaccine==='PVRV'}/> PVRV</label>
    </div>
    <div className="arc-block">
     <h3>CATEGORY:</h3>
     {['I','II','III'].map(c=><label key={c}><Box on={e.category===c}/> {c}</label>)}
    </div>
    <label className="arc-block tight"><span>BOOSTER:</span><Box on={!!e.booster}/></label>
    <label className="arc-block tight"><span>PRE-EXP:</span><Box on={!!e.preExp}/></label>
   </div>
   <div className="arc-center">
    <h3>Chief Complaints</h3>
    <div className="arc-complaint-side"><span><Box on={regions.some(site=>site.side==='L'||site.side==='Both')}/> L</span><span><Box on={regions.some(site=>site.side==='R'||site.side==='Both')}/> R</span></div>
    <div className="arc-bodies">
     <svg viewBox="0 0 460 360" aria-label="Bite site">
      <image href={bodyMap} x="0" y="0" width="460" height="345" preserveAspectRatio="xMidYMid meet"/>
      {points.map(([x,y], i)=><g className="body-marker" key={i}><circle cx={x} cy={y} r="16"/><circle cx={x} cy={y} r="6"/></g>)}
     </svg>
    </div>
    {(e.chief||regions.length>0)&&<p className="arc-chief">{[e.chief,complaintRegionText(e)].filter(Boolean).join(' · ')}</p>}
   </div>
   <div className="arc-right">
    <div className="arc-row"><b>Bitting Animal:</b> <Box on={e.animal==='Dog'}/> Dog <Box on={e.animal==='Cat'}/> Cat <Box on={e.animal==='Others'}/> Oth: <u className="arc-animal-other">{e.animal==='Others'?e.animalOther:''}</u></div>
    <div className="arc-row"><b>Type of Bite:</b> <Box on={e.biteType==='Bite'}/> Bite <Box on={e.biteType==='Non-Bite'}/> Non-Bite</div>
    <div className="arc-row arc-indent">Pet: <YN v={e.pet}/> Vaccinated: <YN v={e.vaccinated}/> Stray: <YN v={e.stray}/></div>
    <div className="arc-row arc-indent">Owned: <YN v={e.owned}/> If not, whom: <u className="arc-owner-line">{e.owned?'':(e.owner||'')}</u></div>
    <div className="arc-row arc-indent"><span className="arc-gold-label">Date of bite:</span> <u>{slash(e.biteDate)}</u> Time: <u>{e.biteTime||''}</u></div>
    <div className="arc-row arc-indent"><span className="arc-gold-label">SOB:</span> <Box on={regions.some(site=>site.side==='L'||site.side==='Both')}/> L <Box on={regions.some(site=>site.side==='R'||site.side==='Both')}/> R &nbsp; POB: <u>{e.place||''}</u></div>
    <div className="arc-row"><b>Washing of Wound:</b> <YN v={e.washed}/> Tandok: <YN v={e.tandok}/></div>
    <div className="arc-row"><b>TYPE OF WOUND:</b></div>
    <div className="arc-row wrap">{['Abrasion','Lacerated','Bruised','Healed'].map(w=><label key={w}><Box on={(e.wound||[]).includes(w)}/> {w}</label>)}</div>
    <div className="arc-row arc-section-gap"><b className="arc-medical-heading">MEDICAL HISTORY:</b></div>
    <div className="arc-row wrap">
     <span>IDDM: <YN v={h.iddm}/></span>
     <span>Kidney Disease: <YN v={h.kidney}/></span>
     <span>Others: <u>{h.others||''}</u></span>
     <span>Dialysis: <YN v={h.dialysis}/></span>
     <span>Cancer: <YN v={h.cancer}/></span>
     <span>Allergy: <YN v={h.allergy}/></span>
     <span>Steroids: <YN v={h.steroids}/></span>
     <span>Insulin: <YN v={h.insulin}/></span>
    </div>
    <div className="arc-row">BP: <u>{e.bp||''}</u> Wt: <u>{e.weight||''}</u> Temp: <u>{e.temp||''}</u></div>
   </div>
  </div>

  <div className="arc-lower">
   <div className="arc-doses">{paperDays.filter(row=>row.day!=='D14'||e.regimen==='IM'||info.given.some(x=>x.day==='D14')).map(row=><DoseBlock key={row.day} row={row} booster={e.booster} scheduled={recordedDoseScheduledDate(row.day,info.given,addDays)} g={info.given.find(x=>x.day===row.day||(e.preExp&&row.day==='D28'&&x.day==='D21'))}/>)}</div>
   <div className="arc-side">
    <div className="arc-panel arc-consent-panel">
     <h3>CONSENT FORM</h3>
     <div className="arc-indent arc-consent-block">
      <div className="arc-sign-name arc-signature-slot">
       {(e.consentSignature||e.referredConsent?.signature)&&<ClearPrintSignature src={e.consentSignature||e.referredConsent.signature} alt="Admission signature" className="arc-signature-overlay" strengthen/>}
       <span>{e.consentSignature?e.consentBy:(e.referredConsent?.signer||'')}</span>
      </div>
      <div className="arc-sign-rule" aria-hidden="true"/>
      <p className="arc-sign-label">SIGNATURE OVER PRINTED NAME</p>
      {!e.consentSignature&&e.referredConsent?.signature&&<p className="arc-sign-label">RECORDED AT {e.referredConsent.branch?.toUpperCase()} · {e.referredConsent.registry}</p>}
     </div>
    </div>
    <div className="arc-panel">
     <h3>TETANUS TOXOID:</h3>
     {ttEntries.map((entry,i)=>{const tt=entry.value;return <div className="arc-indent" key={i}>
      {entry.branch&&e.referralProgress&&<p>Branch: <b>{entry.branch}</b></p>}
      <p>Date: <u>{slash(tt.date)}</u> Time: <u>{tt.time||''}</u></p>
      <p>With Previous <Box on={!!tt.withPrevious}/></p>
      {tt.withPrevious&&tt.previousRemarks&&<p>Previous TT remarks: {tt.previousRemarks}</p>}
      <p>Refused: {tt.refused?(tt.refusalReason||'Not provided'):<Box on={false}/>}</p>
      {tt.refused&&tt.refusalSignature&&<div className="arc-refusal-sign"><ClearPrintSignature src={tt.refusalSignature} alt="Patient or guardian signature for TT refusal" strengthen/><span>{tt.refusalSigner} · {tt.refusalSignedAt?new Date(tt.refusalSignedAt).toLocaleDateString('en-PH',{timeZone:'Asia/Manila'}):''}</span></div>}
     </div>})}
    </div>
    <div className="arc-panel">
     {erigEntries.map((entry,i)=>{const er=entry.value,brand=(er.brand||'').toLowerCase();return <div key={i}>
      <h3>ERIG: <span className="arc-erig-options"><Box on={brand.includes('equirab')}/> EQUIRAB <Box on={brand.includes('vinrab')}/> VINRAB{brand.includes('hrig')&&<u> HRIG</u>}</span></h3>
      <div className="arc-indent">
       {entry.branch&&e.referralProgress&&<p>Branch: <b>{entry.branch}</b></p>}
       <p>Date: <u>{slash(er.date)}</u></p>
       <p>Time of Skin Test: <u>{er.skinTime||''}</u></p>
       <p>Result of ST: <u>{er.skinResult||''}</u> Weight: <u>{er.weight||''}</u></p>
       <p>Infiltration: <YN v={er.infiltration}/> ML used: <u>{er.ml||''}</u> ml</p>
       <p>Refused: {er.refused?(er.refusalReason||'Not provided'):<Box on={false}/>}</p>
       {er.refused&&er.refusalSignature&&<div className="arc-refusal-sign"><ClearPrintSignature src={er.refusalSignature} alt="Patient or guardian signature for ERIG refusal" strengthen/><span>{er.refusalSigner} · {er.refusalSignedAt?new Date(er.refusalSignedAt).toLocaleDateString('en-PH',{timeZone:'Asia/Manila'}):''}</span></div>}
      </div>
     </div>})}
    </div>
    <div className="arc-panel">
     <h3>PROGRESS NOTE:</h3>
     <div className="arc-indent">
      <div className="arc-progress-fields">
       <div className="arc-progress-checks">
        <label><Box on={!!pr.healthy}/> Patient is Healthy:</label>
        <label><Box on={!!pr.healed}/> Wound is healed</label>
       </div>
       <p className="arc-progress-others"><span>Others(please specify):</span><u>{pr.others||''}</u></p>
      </div>
     </div>
     <div className="arc-doc">
      <div className="arc-sign-name arc-signature-slot">
       {e.doctorSignature&&<ClearPrintSignature src={e.doctorSignature} alt="Doctor signature" className="arc-signature-overlay" strengthen/>}
       <span>{e.doctorDisplayName||e.doctor||''}</span>
      </div>
      <div className="arc-sign-rule" aria-hidden="true"/>
      <p className="arc-sign-label">{e.doctor&&!e.doctorSignature?'Doctor’s Signature · Pending':'Doctor’s Signature'}</p>
     </div>
    </div>
   </div>
  </div>

  <div className="arc-remarks">
   <b>REMARKS:</b>
   <label><Box on={st==='Complete'}/> Complete</label>
   <label><Box on={st==='Incomplete'}/> Incomplete</label>
   <label><Box on={st==='Transferred'}/> Transferred</label>
  </div>
 </div>
}
