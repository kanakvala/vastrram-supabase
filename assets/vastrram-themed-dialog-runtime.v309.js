(function(){
 const svgFor=kind=>{
  if(kind==='delete')return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v6m4-6v6"/></svg>';
  if(kind==='complete')return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6"/><path d="M12 22a10 10 0 1 0-10-10"/></svg>';
  if(kind==='restore')return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7v5h5M4.8 12a7.5 7.5 0 1 0 2-5"/><path d="M12 7v5l3 2"/></svg>';
  if(kind==='settle')return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v14H4zM8 9h8M8 13h5"/><path d="m15 16 2 2 4-4"/></svg>';
  return '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-8h.01"/></svg>';
 };
 function present(message,options={},confirmation=false){
  return new Promise(resolve=>{
   if(!document.getElementById('modal')){console.warn('VastrRam popup root is unavailable:',String(message??''));resolve(false);return;}
   const title=String(options.title||(confirmation?'Please confirm':'Notice'));
   const danger=!!options.danger,icon=options.icon||(danger?'delete':'info');
   const confirmText=String(options.confirmText||'Confirm'),cancelText=String(options.cancelText||'Cancel');
   const actions=confirmation
    ?`<div class="v211-browser-dialog-actions"><button type="button" class="v211-browser-dialog-cancel" id="v211DialogCancel">${esc(cancelText)}</button><button type="button" class="v211-browser-dialog-confirm ${danger?'is-danger':''}" id="v211DialogConfirm"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg>${esc(confirmText)}</button></div>`
    :`<div class="v211-browser-dialog-actions is-single"><button type="button" class="v211-browser-dialog-confirm" id="v211DialogOk">${esc(options.okText||'Got it')}</button></div>`;
   openModal(title,`<section class="v211-browser-dialog ${danger?'is-danger':''} ${options.success?'is-success':''}"><div class="v211-browser-dialog-message"><span class="v211-browser-dialog-icon">${svgFor(icon)}</span><div class="v211-browser-dialog-copy"><small>${esc(options.kicker||(confirmation?(danger?'CONFIRM ACTION':'CONFIRMATION REQUIRED'):'VASTRRAM NOTIFICATION'))}</small><b>${esc(title)}</b><p>${esc(String(message??''))}</p></div></div>${actions}</section>`);
   const modal=document.getElementById('modal'),closeButton=document.getElementById('closeModal'),backButton=document.getElementById('modalBackButton');
   const oldClose=closeButton?.onclick,oldBack=backButton?.onclick;
   modal.classList.add('v211-themed-browser-dialog');
   let finished=false;
   const keyHandler=event=>{if(event.key==='Escape'){event.preventDefault();event.stopImmediatePropagation();finish(false);}};
   const cleanup=()=>document.removeEventListener('keydown',keyHandler,true);
   const finish=value=>{
    if(finished)return;finished=true;cleanup();
    if(closeButton)closeButton.onclick=oldClose||null;
    if(backButton)backButton.onclick=oldBack||null;
    modal.classList.remove('v211-themed-browser-dialog');
    if(typeof __vastrramModalStack!=='undefined'&&__vastrramModalStack.length)restorePreviousModal();
    else closeModal();
    resolve(value);
   };
   if(closeButton)closeButton.onclick=()=>finish(confirmation?false:true);
   if(backButton)backButton.onclick=()=>finish(false);
   if(confirmation){
    document.getElementById('v211DialogCancel').onclick=()=>finish(false);
    document.getElementById('v211DialogConfirm').onclick=()=>finish(true);
   }else document.getElementById('v211DialogOk').onclick=()=>finish(true);
   document.addEventListener('keydown',keyHandler,true);
   requestAnimationFrame(()=>document.getElementById(confirmation?'v211DialogConfirm':'v211DialogOk')?.focus());
  });
 }
 window.showVastrRamConfirm=(message,options={})=>present(message,options,true);
 window.showVastrRamNotice=(message,options={})=>present(message,options,false);
 window.alert=message=>{void window.showVastrRamNotice(String(message??''));};
})();

// v238 compact order-card filter bindings
bindOrdersCardFilters();
// Replace native browser select popups for every Orders and Payments filter.
enhanceNotificationSelects(document);
