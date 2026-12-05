/**
 * Cloud Technologiess — High-Ticket Digital Marketing Enquiry Controller
 * Connects #marketingForm on digital-marketing-enquiry.html to POST /api/enquiries
 * and presents the WhatsApp confirmation modal (#mktSuccessModal).
 */
(function() {
  'use strict';

  const WHATSAPP_NUMBER = '918830464841';

  function getApiBase() {
    return (window.CLOUD_CONFIG && window.CLOUD_CONFIG.apiUrl ? window.CLOUD_CONFIG.apiUrl : '').replace(/\/$/, '');
  }

  window.toggleMobileMenu = function() {
    const drawer = document.getElementById('mobileNavDrawer');
    const backdrop = document.getElementById('mobileNavBackdrop');
    if (!drawer) return;
    const isOpen = drawer.classList.toggle('open');
    if (backdrop) backdrop.classList.toggle('open', isOpen);
    document.body.classList.toggle('menu-open', isOpen);
    document.body.style.overflow = isOpen ? 'hidden' : '';
  };

  window.closeMarketingSuccess = function() {
    const modal = document.getElementById('mktSuccessModal');
    if (modal) modal.style.display = 'none';
  };

  function setFieldError(errId, hasError) {
    const errEl = document.getElementById(errId);
    if (!errEl) return;
    errEl.style.display = hasError ? 'block' : 'none';
    const grp = errEl.closest('.form-group');
    if (grp) grp.classList.toggle('has-error', hasError);
  }

  document.addEventListener('DOMContentLoaded', () => {
    const form = document.getElementById('marketingForm');
    if (!form) return;

    // Ensure inline validation messages start hidden
    form.querySelectorAll('.form-error-msg').forEach(el => {
      el.style.display = 'none';
    });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();

      const name = (document.getElementById('mktName')?.value || '').trim();
      const brand = (document.getElementById('mktBrand')?.value || '').trim();
      const phoneRaw = (document.getElementById('mktPhone')?.value || '').replace(/\D/g, '');
      const category = (document.getElementById('mktCategory')?.value || '').trim();
      const location = (document.getElementById('mktLocation')?.value || '').trim();
      const url = (document.getElementById('mktUrl')?.value || '').trim();
      const services = Array.from(form.querySelectorAll('input[name="mktServices"]:checked')).map(c => c.value);
      const adBudget = (document.getElementById('mktAdBudget')?.value || '').trim();
      const challenge = (document.getElementById('mktChallenge')?.value || '').trim();
      const notes = (document.getElementById('mktNotes')?.value || '').trim();

      const errs = {
        errName: name.length < 2,
        errBrand: brand.length < 2,
        errPhone: phoneRaw.length < 10,
        errCategory: !category,
        errLocation: location.length < 2,
        errServices: services.length === 0,
        errAdBudget: !adBudget,
        errChallenge: !challenge
      };

      let hasAnyError = false;
      Object.entries(errs).forEach(([id, flag]) => {
        setFieldError(id, flag);
        if (flag) hasAnyError = true;
      });

      if (hasAnyError) {
        const firstErrGroup = form.querySelector('.form-group.has-error');
        if (firstErrGroup) firstErrGroup.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return;
      }

      const cleanPhone = phoneRaw.slice(-10);
      const compiledDetails = [
        `Brand: ${brand}`,
        `Location: ${location}`,
        `Services: ${services.join(', ')}`,
        `Monthly Ad Budget: ${adBudget}`,
        `Challenge: ${challenge}`,
        url ? `Link: ${url}` : '',
        notes ? `Notes: ${notes}` : ''
      ].filter(Boolean).join(' | ');

      let waUrl = `https://wa.me/${WHATSAPP_NUMBER}?text=${encodeURIComponent(
        `Hello Cloud Technologiess, I submitted a Digital Marketing Enquiry.\nName: ${name}\nBrand: ${brand}\nPhone: ${cleanPhone}\nCategory: ${category}\n${compiledDetails}`
      )}`;

      const submitBtn = document.getElementById('submitMktBtn');
      const origHtml = submitBtn ? submitBtn.innerHTML : '';
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = 'Submitting Marketing Enquiry...';
      }

      let apiError = null;
      try {
        const res = await fetch(`${getApiBase()}/api/enquiries`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name,
            phone: cleanPhone,
            service: `Digital Marketing - ${category}`,
            message: compiledDetails,
            source: 'digital-marketing-page'
          })
        });
        const json = await res.json().catch(() => ({}));
        if (res.ok && json.success) {
          if (json.whatsappUrl) waUrl = json.whatsappUrl;
        } else {
          apiError = json.error || 'Failed to submit enquiry. Please try again.';
        }
      } catch (err) {
        console.warn('[MarketingEnquiry] Backend request failed, using WhatsApp fallback:', err.message);
      } finally {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.innerHTML = origHtml;
        }
      }

      if (apiError) {
        alert(apiError);
        return;
      }

      const leadNameEl = document.getElementById('successLeadName');
      const brandNameEl = document.getElementById('successBrandName');
      const waCtaEl = document.getElementById('directWhatsAppCTA');
      const successModal = document.getElementById('mktSuccessModal');

      if (leadNameEl) leadNameEl.textContent = name;
      if (brandNameEl) brandNameEl.textContent = brand;
      if (waCtaEl) waCtaEl.href = waUrl;
      if (successModal) {
        successModal.style.display = 'flex';
        successModal.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      form.reset();
    });
  });
})();
