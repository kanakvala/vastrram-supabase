(function(){
 if(window.__vastrramDeliveryTrackingRelease)return;
 window.__vastrramDeliveryTrackingRelease=true;
 const iconSvg='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.5 11.5a8.5 8.5 0 0 1-12.6 7.4L4 20l1.2-4A8.5 8.5 0 1 1 20.5 11.5Z"/><path d="M9 8.5c.5 2 2 3.5 4.5 4.5l1.4-1.3 2 1c-.3 1.7-1.4 2.4-3 2.1-3.8-.8-6.3-3.4-7-7"/></svg>';
 window.whatsappDelivery=async function(orderId){
  const order=orders.find(row=>String(row.id)===String(orderId));
  if(!order)throw new Error('Order not found.');
  if(!order.customerId)throw new Error('This order is not linked to a customer account.');
  const waWindow=window.open('about:blank','_blank');
  if(!waWindow)throw new Error('Allow popups for this website to open WhatsApp.');
  try{
   const customer=customers.find(row=>String(row.id)===String(order.customerId))||{};
   await refreshInvoiceUpi();
   const account=await syncPublicCustomerAccount(order.customerId);
   const snapshot=await db.collection('publicCustomerAccounts').doc(account.token).collection('invoices').doc(String(order.id)).get();
   const current=snapshot.exists?(snapshot.data().order||order):order;
   const stage=deliveryStatusOf(current);
   const orderShortLinks=account.shortLinksByOrderId?.[String(order.id)]||{};
   const trackingUrl=orderShortLinks.tracking?vastrramShortLinkUrl(orderShortLinks.tracking):location.href.split('#')[0]+'#delivery='+encodeURIComponent(account.token)+'&order='+encodeURIComponent(order.id);
   const due=orderOutstandingAmount(current);
   const paymentUrl=due>0?(orderShortLinks.payment?vastrramShortLinkUrl(orderShortLinks.payment):location.href.split('#')[0]+'#customerpay='+encodeURIComponent(account.token)+'&bill='+encodeURIComponent(order.id)):'';
   const name=String(customer.name||'Customer'),orderNo=String(current.orderNo||current.id||orderId);
   const stageNote=stage==='Delivered'?'Your order has been marked as delivered.':stage==='Shipped'?'Your order has been shipped and is with the delivery partner.':stage==='Ready to ship'?'Your order is ready to ship.': 'Your order is being prepared. You can follow its delivery progress using the link below.';
   await ensureWhatsAppTemplatesLoaded();
   const values=buildWhatsAppTemplateValues(current,customer,{trackingUrl,paymentUrl,deliveryStatus:stage,deliveryStatusNote:stageNote,aggregateBalance:account.aggregateBalance||0,invoiceCount:account.invoiceCount||0,advanceBalance:account.advanceBalance||customer.advanceBalance||0});
   const message=renderWhatsAppTemplate(whatsappTemplateBodyFor('delivery_tracking'),values);
   const digits=customerWhatsAppDigits(customer.phone);
   waWindow.location.href=(digits?'https://wa.me/'+digits:'https://wa.me/')+'?text='+encodeURIComponent(message);
  }catch(error){try{waWindow.close();}catch(_){}throw error;}
 };

 async function openPublicDeliveryPage(){
  let publicRouteHash=location.hash;
  try{publicRouteHash=await window.resolveVastrRamPublicShortLinkHash(location.hash);}catch(_){return;}
  if(!/^#delivery=/.test(publicRouteHash))return;
  const params=new URLSearchParams(publicRouteHash.slice(1));
  const token=String(params.get('delivery')||''),orderId=String(params.get('order')||'');
  window.PUBLIC_INVOICE_MODE=true;
  document.body.classList.add('public-invoice-mode','public-delivery-mode');
  document.body.classList.remove('auth-pending');
  hideAdminShellForPublicPage();
  const app=document.getElementById('appView'),login=document.getElementById('loginView');
  if(app)app.classList.add('hidden');if(login)login.classList.add('hidden');
  const root=document.createElement('main');root.className='public-delivery-page';root.innerHTML='<div class="public-delivery-shell"><div class="public-delivery-card">Loading your order tracking details…</div></div>';
  document.body.appendChild(root);
  const fail=message=>{root.innerHTML='<div class="public-delivery-shell"><div class="public-delivery-brand"><div class="public-delivery-brand-lockup"><span class="public-delivery-brand-mark">V</span><span>VASTRRAM<small>BY MONIKA</small></span></div><span class="public-delivery-secure">🔒 SECURE TRACKING</span></div><section class="public-delivery-error"><span class="mark">!</span><h1>Tracking link unavailable</h1><p>'+esc(message)+'</p></section><div class="public-delivery-footer">For help, please contact VastrRam by Monika.</div></div>';};
  if(!token||!orderId){fail('This tracking link is incomplete. Please ask VastrRam by Monika to share the tracking link again.');return;}
  try{
   const accountRef=db.collection('publicCustomerAccounts').doc(token),accountSnap=await accountRef.get();
   if(!accountSnap.exists)throw new Error('This tracking link is not valid anymore. Please request a fresh link.');
   const account=accountSnap.data()||{},invoiceRef=accountRef.collection('invoices').doc(orderId);
   // The public account document carries the aggregate balance across every customer bill.
   // Use it here so the tracking page itself does not depend on invoice-collection list access.
   const accountOutstanding=Math.max(0,Number(account.aggregateBalance||0));
   const hasAnyOutstandingBill=accountOutstanding>0.009;
   const settledAdvanceEnabled=account.showSettledAdvancePaymentOption!==undefined
    ?account.showSettledAdvancePaymentOption!==false
    :invoicePaymentSettings.showSettledAdvancePaymentOption!==false;
   const render=async snapshot=>{
    if(!snapshot||!snapshot.exists){fail('Order tracking details were not found. Please request a fresh link from VastrRam by Monika.');return;}
    const data=snapshot.data()||{},order={...(data.order||data),id:String((data.order||data).id||snapshot.id),orderNo:String((data.order||data).orderNo||data.invoiceNo||snapshot.id),amount:Number((data.order||data).amount??data.amount??0),paidAmount:Number((data.order||data).paidAmount??data.paidAmount??0),balanceAmount:Number((data.order||data).balanceAmount??data.balanceAmount??0),deliveryStatus:String((data.order||data).deliveryStatus||'Ordered'),deliveryPartner:String((data.order||data).deliveryPartner||''),trackingId:String((data.order||data).trackingId||''),deliveryDate:String((data.order||data).deliveryDate||''),completedDate:String((data.order||data).completedDate||''),createdDate:String((data.order||data).createdDate||(data.order||data).date||'')};
    const stage=deliveryStatusOf(order),balance=orderOutstandingAmount(order),items=orderItems(order),progress=deliveryProgressMarkup(order);
    const paymentBaseUrl=location.href.split('#')[0]+'#customerpay='+encodeURIComponent(token);
    const invoiceOrderForLink={...order,shortLinks:data.shortLinks||{},customerId:String(order.customerId||account.customerId||''),customer:{id:String(order.customerId||account.customerId||''),name:String(account.customerName||'Customer'),phone:String(account.phone||''),address:String(account.address||''),city:String(account.city||''),publicAccountToken:token}};
    const paymentUrl=await publicPaymentUrlForOrder(invoiceOrderForLink,token);
    const advancePaymentUrl=account.shortLinks?.advance?vastrramShortLinkUrl(account.shortLinks.advance):paymentBaseUrl;
    const invoiceUrl=await publicInvoiceUrlForOrder(invoiceOrderForLink,token);
    const statusText=stage==='Delivered'?'Your order has been delivered. Thank you for shopping with us.':stage==='Shipped'?'Your order is on the way with the delivery partner.':stage==='Ready to ship'?'Your order is packed and ready for dispatch.':'Your order has been recorded. Delivery progress will appear here as it moves forward.';
    root.innerHTML=`<div class="public-delivery-shell">
     <div class="public-delivery-brand"><div class="public-delivery-brand-lockup"><span class="public-delivery-brand-mark">V</span><span>VASTRRAM<small>BY MONIKA</small></span></div><span class="public-delivery-secure">🔒 SECURE ORDER TRACKING</span></div>
     <header class="public-delivery-hero"><div class="public-delivery-hero-content"><span class="public-delivery-eyebrow">YOUR ORDER, EVERY STEP OF THE WAY</span><h1>Hello ${esc(account.customerName||'there')} 👋</h1><p>${esc(statusText)}</p><div class="public-delivery-hero-meta"><span class="public-delivery-order-chip">Order #${esc(order.orderNo||order.id)}</span><span class="public-delivery-stage-chip">${esc(stage)}</span></div></div></header>
     <section class="public-delivery-card public-delivery-progress-card"><div class="public-delivery-section-title"><div><small>LIVE DELIVERY JOURNEY</small><h2>Track your order</h2></div></div>${progress}</section>
     <section class="public-delivery-card"><div class="public-delivery-section-title"><div><small>DELIVERY INFORMATION</small><h2>Shipment details</h2></div></div><div class="public-delivery-facts"><div class="public-delivery-fact"><small>Delivery date</small><b>${esc(displayDate(order.deliveryDate||'')||'Not set')}</b></div><div class="public-delivery-fact"><small>Completed date</small><b>${esc(displayDate(order.completedDate||'')||'Not completed')}</b></div><div class="public-delivery-fact"><small>Delivery partner</small><b>${esc(order.deliveryPartner||'Not provided')}</b></div><div class="public-delivery-fact"><small>Tracking / AWB ID</small><b>${esc(order.trackingId||'Not provided')}</b></div></div></section>
     <section class="public-delivery-card"><div class="public-delivery-section-title"><div><small>YOUR PURCHASE</small><h2>Order items</h2></div><span class="public-delivery-order-chip">${items.length} item${items.length===1?'':'s'}</span></div><div class="public-delivery-items">${items.map(item=>`<div class="public-delivery-item"><span>${esc(item.name||'Product')}</span><b>Qty ${esc(item.qty||1)}</b></div>`).join('')||'<div class="public-delivery-item"><span>Order item details</span><b>—</b></div>'}</div></section>
     <section class="public-delivery-card public-delivery-bill-actions"><div class="public-delivery-section-title"><div><small>YOUR BILL</small><h2>Invoice &amp; payment</h2></div></div><p class="public-delivery-actions-note">View this order’s invoice or make a payment on your customer account.</p><div class="public-delivery-actions"><a class="public-delivery-action-button public-delivery-invoice-button" href="${esc(invoiceUrl)}" target="_blank" rel="noopener"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3h8l4 4v14H7zM15 3v5h4M10 12h6M10 16h6"/></svg><span>View invoice</span></a>${(hasAnyOutstandingBill||balance>0.009)?`<a class="public-delivery-action-button public-delivery-payment-button" href="${esc(paymentUrl)}" target="_blank" rel="noopener"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7h18v12H3zM3 10h18M7 15h4"/><path d="M16 15h2"/></svg><span>Pay bill</span></a>`:settledAdvanceEnabled?`<a class="public-delivery-action-button public-delivery-advance-button" href="${esc(advancePaymentUrl)}" target="_blank" rel="noopener"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v18M5 10l7-7 7 7"/><path d="M5 15v5h14v-5"/></svg><span>Pay advance</span></a>`:`<span class="public-delivery-action-button public-delivery-payment-button is-settled" aria-disabled="true"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg><span>All bills paid</span></span>`}</div></section>
     <div class="public-delivery-footer">This secure tracking page is shared by VastrRam by Monika.<br>Order details are updated when the store updates your delivery progress.</div>
    </div>`;
    document.title='Track Order '+(order.orderNo||order.id)+' | VastrRam by Monika';
   };
   const first=await invoiceRef.get();await render(first);
   // Keep the customer page current while it remains open.
   if(typeof invoiceRef.onSnapshot==='function')invoiceRef.onSnapshot(render,error=>{console.warn('Delivery tracking live update unavailable:',error);});
  }catch(error){fail(error&&error.message||'Unable to load your tracking details. Please try again later.');}
 }
 if(location.hash.startsWith('#delivery=')||location.hash.startsWith('#s='))openPublicDeliveryPage();
})();
