import React from 'react'
import { isLifeMedBranch } from './clinicName'
import { ArrowUpRight, ChevronDown, ChevronLeft, ChevronRight, Eye, EyeOff, Search, X } from 'lucide-react'
export function BrandLogo({className='brand-logo',alt,branch}){const lifeMed=isLifeMedBranch(branch);return <img src={lifeMed?'/lifemed-mark.png':'/arc-mark.png'} alt={alt||(lifeMed?'LifeMed Animal Bite Clinic':'ARC Anti Rabies Clinic')} className={className+(lifeMed?' brand-logo-lifemed':'')}/>}
export function PartnerLogo({className='brand-partner'}){return <span className={className}><img src="/lifemed-mark.png" alt="LIFE MED Animal Bite Clinic" className="brand-logo"/></span>}

export function IconButton({icon:Icon,onClick,label,className=''}){return <button className={'icon-button '+className} onClick={onClick} title={label} aria-label={label}><Icon size={18}/></button>}
export function Button({children,onClick,icon:Icon,variant='primary',type='button',disabled=false,className=''}){
 const [working,setWorking]=React.useState(false),workingRef=React.useRef(false),mounted=React.useRef(true)
 React.useEffect(()=>{mounted.current=true;return()=>{mounted.current=false}},[])
 const click=e=>{if(disabled||workingRef.current||!onClick)return;const result=onClick(e);if(result&&typeof result.then==='function'){workingRef.current=true;setWorking(true);Promise.resolve(result).finally(()=>{workingRef.current=false;if(mounted.current)setWorking(false)})}}
 return <button type={type} disabled={disabled||working} onClick={click} aria-busy={working||undefined} className={'button '+variant+' '+className}>{working?<span className="button-spinner" aria-hidden="true"/>:Icon&&<Icon size={16}/>}<span>{working?'Working…':children}</span></button>
}
export function Card({children,title,action,className=''}){return <section className={'card '+className}>{(title||action)&&<div className="card-header"><h3>{title}</h3>{action}</div>}{children}</section>}
export function Badge({children,tone}){const value=String(children||'');const t=tone||(/completed|paid|active|accepted|approved|available|on time|accredited/i.test(value)?'green':/pending|upcoming|low|due today|near expiry/i.test(value)?'amber':/missed|rejected|expired|inactive|critical/i.test(value)?'red':'slate');return <span className={'badge '+t}><span className="badge-dot"/>{children}</span>}
export function StatCard({label,value,change,icon:Icon,tone='teal',onClick}){return <button className="stat-card" onClick={onClick}><div className="stat-top"><span className={'stat-icon '+tone}><Icon size={20}/></span><ArrowUpRight size={16} className="muted"/></div><div className="stat-value">{value}</div><div className="stat-label">{label}</div>{change&&<div className="stat-change">{change}</div>}</button>}
export function SearchBox({value,onChange,placeholder='Search records...'}){return <div className="search-box"><Search size={17}/><input value={value} onChange={e=>onChange(e.target.value)} placeholder={placeholder}/></div>}
export function Select({value,onChange,options,allLabel,ariaLabel}){return <div className="select-wrap"><select aria-label={ariaLabel||allLabel} value={value} onChange={e=>onChange(e.target.value)}>{allLabel&&<option value="">{allLabel}</option>}{options.map(x=>Array.isArray(x)?<option key={x[0]} value={x[0]}>{x[1]}</option>:<option key={x} value={x}>{x}</option>)}</select><ChevronDown size={15}/></div>}
export function Table({columns,rows,onRowClick,pageSize=10,empty='No records match your filters.'}){const [page,setPage]=React.useState(1);React.useEffect(()=>setPage(1),[rows.length]);const pages=Math.max(1,Math.ceil(rows.length/pageSize));const current=Math.min(page,pages);return <><div className="table-scroll"><table><thead><tr>{columns.map((col,i)=><th key={i}>{typeof col==='string'?col:col.label}</th>)}</tr></thead><tbody>{rows.slice((current-1)*pageSize,current*pageSize).map((row,i)=><tr key={row.id||i} onClick={onRowClick?()=>onRowClick(row):undefined} className={onRowClick?'clickable':''}>{columns.map((col,j)=><td key={j}>{typeof col==='string'?row[col]:col.render?col.render(row):row[col.key]}</td>)}</tr>)}</tbody></table>{!rows.length&&<div className="empty-table">{empty}</div>}</div>{rows.length>pageSize&&<div className="pagination"><span>Showing {(current-1)*pageSize+1}–{Math.min(current*pageSize,rows.length)} of {rows.length}</span><div><button disabled={current===1} onClick={()=>setPage(current-1)}><ChevronLeft size={16}/></button><span>{current} / {pages}</span><button disabled={current===pages} onClick={()=>setPage(current+1)}><ChevronRight size={16}/></button></div></div>}</>}
const ValidationContext=React.createContext(false)
export function Modal({title,children,onClose,footer,width='normal'}){const [attempted,setAttempted]=React.useState(false);const modalRef=React.useRef(null);const validate=e=>{if(!e.target.closest('button.primary'))return;setAttempted(true);const first=modalRef.current?.querySelector('.modal-body [required]:not(:disabled):invalid');if(first)first.focus()};return <ValidationContext.Provider value={attempted}><div className="modal-backdrop" onMouseDown={onClose}><div ref={modalRef} className={'modal '+width} onMouseDown={e=>e.stopPropagation()}><div className="modal-head"><h2>{title}</h2><IconButton icon={X} onClick={onClose} label="Close"/></div><div className="modal-body">{children}</div>{footer&&<div className="modal-footer" onClickCapture={validate}>{footer}</div>}</div></div></ValidationContext.Provider>}
export function Confirm({title,children,confirm='OK',cancel='Cancel',onConfirm,onClose}){return <Modal title={title} onClose={onClose} width="compact" footer={<><Button variant="secondary" onClick={onClose}>{cancel}</Button><Button onClick={onConfirm}>{confirm}</Button></>}>{typeof children==='string'||children==null?<p className="card-note">{children}</p>:children}</Modal>}
const searchKey = value => value.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim()

export function SearchField({label,options,value,onChange,help}) {
  const id = React.useId()
  const [query,setQuery] = React.useState(null)
  const [index,setIndex] = React.useState(0)
  const open = query !== null
  const missing = React.useContext(ValidationContext) && !value
  const term = searchKey(query || '')
  const matches = options.filter(name => searchKey(name).includes(term))
    .sort((a,b) => searchKey(a).indexOf(term) - searchKey(b).indexOf(term))
  const choose = name => {
    onChange(name)
    setQuery(null)
  }
  function keyDown(event) {
    const key = event.key
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      event.preventDefault()
      if (!open) setQuery('')
      const next = !open ? 0 : Math.max(0,Math.min(matches.length-1,index+(key==='ArrowDown'?1:-1)))
      setIndex(next)
      document.getElementById(id+'-'+next)?.scrollIntoView({block:'nearest'})
    } else if (open && key === 'Enter') {
      event.preventDefault()
      if (matches[index]) choose(matches[index])
    } else if (open && key === 'Escape') {
      event.stopPropagation()
      event.preventDefault()
      setQuery(null)
    }
  }
  return <div className={'field'+(missing?' field-invalid':'')}>
    <span><label htmlFor={id}>{label} <b>*</b></label></span>
    <div className="location-picker">
      <input id={id} role="combobox" autoComplete="off" aria-autocomplete="list" aria-expanded={open}
        aria-controls={id+'-list'} aria-activedescendant={open && matches[index] ? id+'-'+index : undefined}
        aria-required="true" aria-invalid={!!missing} placeholder="Search municipality or city"
        value={query ?? value ?? ''} onFocus={e=>{e.target.select();setQuery('');setIndex(0)}}
        onClick={()=>{if(!open){setQuery('');setIndex(0)}}}
        onBlur={()=>setQuery(null)} onKeyDown={keyDown}
        onChange={e=>{setQuery(e.target.value);setIndex(0)}}/>
      {open && <div id={id+'-list'} role="listbox" aria-label={label}>
        {matches.map((name,i)=><div key={name} id={id+'-'+i} role="option" aria-selected={index===i}
          onMouseDown={event=>event.preventDefault()} onClick={()=>choose(name)}>{name}</div>)}
        {!matches.length && <div role="status">No match. Search for Others.</div>}
      </div>}
      <Search size={16} aria-hidden="true" className="location-search-icon"/>
      <button type="button" className="location-toggle" tabIndex={-1}
        aria-label={open ? 'Close location list' : 'Show all locations'} aria-expanded={open}
        onMouseDown={event=>event.preventDefault()}
        onClick={()=>{
          if (open) return setQuery(null)
          document.getElementById(id)?.focus()
          setQuery('')
          setIndex(0)
        }}>
        <ChevronDown size={16} aria-hidden="true"/>
      </button>
    </div>
    {missing && <small className="field-error" role="alert">This field is required.</small>}
    <small>{help}</small>
  </div>
}

export function Field({label,name,value,onChange,type='text',options,placeholder,required=false,rows=3,disabled=false,help,min,max}){
  const [show,setShow]=React.useState(false)
  const attempted=React.useContext(ValidationContext)
  const missing=attempted&&required&&!disabled&&(value==null||String(value).trim()==='')
  const input=options?<select name={name} value={value??''} onChange={onChange} disabled={disabled} required={required} aria-invalid={missing}><option value="">{placeholder || `Select ${label.toLowerCase()}`}</option>{options.map(x=>Array.isArray(x)?<option key={x[0]} value={x[0]}>{x[1]}</option>:<option key={x} value={x}>{x}</option>)}</select>:type==='textarea'?<textarea name={name} value={value??''} onChange={onChange} rows={rows} placeholder={placeholder} disabled={disabled} required={required} aria-invalid={missing}/>:type==='password'?<div className="password-field"><input name={name} type={show?'text':'password'} value={value??''} onChange={onChange} placeholder={placeholder} disabled={disabled} required={required} aria-invalid={missing} autoComplete="new-password"/><button type="button" className="password-toggle" onClick={()=>setShow(s=>!s)} aria-label={show?'Hide password':'Show password'} title={show?'Hide password':'Show password'}>{show?<EyeOff size={16}/>:<Eye size={16}/>}</button></div>:<input name={name} type={type} value={value??''} onChange={onChange} placeholder={placeholder} disabled={disabled} required={required} aria-invalid={missing} min={min} max={max}/>
  return <label className={'field'+(missing?' field-invalid':'')}><span>{label}{required&&<b> *</b>}</span>{input}{missing&&<small className="field-error" role="alert">This field is required.</small>}{help&&<small>{help}</small>}</label>
}
export function Toggle({label,checked,onChange,disabled=false}){return <label className={'toggle-line'+(disabled?' is-disabled':'')}><input type="checkbox" checked={!!checked} disabled={disabled} onChange={e=>!disabled&&onChange(e.target.checked)}/><span>{label}</span></label>}
export function Choice({label,value,options,onChange,multiple=false,disabled=false}){const sel=v=>multiple?(value||[]).includes(v):value===v;const click=v=>onChange(multiple?(sel(v)?(value||[]).filter(x=>x!==v):[...(value||[]),v]):v);return <div className="choice-field">{label&&<span>{label}</span>}<div className="choice-group">{options.map(o=>{const [v,l]=Array.isArray(o)?o:[o,o];return <button type="button" key={String(v)} className={sel(v)?'active':''} disabled={disabled} aria-pressed={sel(v)} onClick={()=>click(v)}>{l}</button>})}</div></div>}
export function YesNo({label,value,onChange}){return <Choice label={label} value={value} options={[[true,'Y'],[false,'N']]} onChange={onChange}/>}
export function PeriodFilter({value,onChange,modes=['Daily','Monthly','Quarterly','Annual','Date range']}){const set=(k,v)=>onChange({...value,[k]:v});return <div className="period-filter"><div><label>PERIOD</label><Select value={value.mode} onChange={v=>set('mode',v)} options={modes}/></div>{value.mode==='Daily'&&<div><label>DATE</label><input className="date-filter" type="date" value={value.date} onChange={e=>set('date',e.target.value)}/></div>}{value.mode==='Monthly'&&<div><label>MONTH</label><input className="date-filter" type="month" value={value.month} onChange={e=>set('month',e.target.value)}/></div>}{value.mode==='Quarterly'&&<div><label>QUARTER</label><Select value={value.quarter} onChange={v=>set('quarter',v)} options={['2026-Q1','2026-Q2','2026-Q3','2026-Q4'].map(q=>[q,q.replace('-',' ')])}/></div>}{value.mode==='Annual'&&<div><label>YEAR</label><Select value={value.year} onChange={v=>set('year',v)} options={['2025','2026']}/></div>}{value.mode==='Date range'&&<><div><label>FROM</label><input className="date-filter" type="date" value={value.from} onChange={e=>set('from',e.target.value)}/></div><div><label>TO</label><input className="date-filter" type="date" value={value.to} onChange={e=>set('to',e.target.value)}/></div></>}</div>}
export function SectionTitle({eyebrow,title,description,action}){return <div className="section-title"><div>{eyebrow&&<div className="eyebrow">{eyebrow}</div>}<h1>{title}</h1>{description&&<p>{description}</p>}</div>{action&&<div className="section-actions">{action}</div>}</div>}
export function Tabs({items,value,onChange}){return <div className="tabs">{items.map(item=><button key={item} onClick={()=>onChange(item)} className={value===item?'active':''}>{item}</button>)}</div>}
export function Bar({value,max=100,tone='teal'}){return <div className="bar-track"><span className={tone} style={{width:Math.max(2,Math.min(100,value/max*100))+'%'}}/></div>}
export function EmptyState({title,description}){return <div className="empty-state"><h3>{title}</h3><p>{description}</p></div>}

