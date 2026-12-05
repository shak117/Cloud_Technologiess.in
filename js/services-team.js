/**
 * Cloud Technologiess — Subpage Modals, Consultation & Demo Lead Forms
 * Handles Consultation Modal, Demo Website Modal, and mobile drawer controls
 * on services.html and team.html, persisting enquiries via POST /api/enquiries.
 */
(function() {
  'use strict';

  const WHATSAPP_NUMBER = '918830464841';

  function getApiBase() {
    return (window.CLOUD_CONFIG && window.CLOUD_CONFIG.apiUrl ? window.CLOUD_CONFIG.apiUrl : '').replace(/\/$/, '');
  }

  function showModal(modalEl) {
    if (!modalEl) return;
    modalEl.classList.add('open');
    modalEl.style.display = 'flex';
    document.body.style.overflow = 'hidden';
  }

  function hideModal(modalEl) {
    if (!modalEl) return;
    modalEl.classList.remove('open');
    modalEl.style.display = 'none';
    document.body.style.overflow = '';
  }

  window.openConsultationModal = function(preselectService) {
    const modal = document.getElementById('consultationModal');
    const select = document.getElementById('projectTypeSelect');
    if (select && preselectService && preselectService !== 'general') {
      const needle = String(preselectService).toLowerCase();
      for (let i = 0; i < select.options.length; i++) {
        const opt = select.options[i];
        if (opt.value.toLowerCase().includes(needle) || opt.textContent.toLowerCase().includes(needle)) {
          select.selectedIndex = i;
          break;
        }
      }
    }
    showModal(modal);
  };

  window.closeConsultationModal = function() {
    hideModal(document.getElementById('consultationModal'));
  };

  window.openDemoModal = function() {
    showModal(document.getElementById('demoModal'));
  };

  window.closeDemoModal = function() {
    hideModal(document.getElementById('demoModal'));
  };

  window.toggleMobileMenu = function() {
    const drawer = document.getElementById('mobileNavDrawer');
    const backdrop = document.getElementById('mobileNavBackdrop');
    if (!drawer) return;
    const isOpen = drawer.classList.toggle('open');
    if (backdrop) backdrop.classList.toggle('open', isOpen);
    document.body.classList.toggle('menu-open', isOpen);
    document.body.style.overflow = isOpen ? 'hidden' : '';
  };

  /** Submit enquiry to backend API with graceful WhatsApp fallback and inline status banner. */
  async function submitEnquiryPayload({ form, payload, fallbackWaText, statusTarget }) {
    const submitBtn = form.querySelector('button[type="submit"]');
    const origText = submitBtn ? submitBtn.innerHTML : '';
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = 'Submitting...';
    }

    let waUrl = `https://wa.me/${WHATSAPP_NUMBER}?text=${encodeURIComponent(fallbackWaText)}`;
    let savedToServer = false;
    let errorMsg = '';

    try {
      const res = await fetch(`${getApiBase()}/api/enquiries`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json.success) {
        savedToServer = true;
        if (json.whatsappUrl) waUrl = json.whatsappUrl;
      } else {
        errorMsg = json.error || 'Could not submit enquiry. Please check your details.';
      }
    } catch (err) {
      console.warn('[Enquiry] API offline, falling back to direct WhatsApp:', err.message);
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.innerHTML = origText;
      }
    }

    if (errorMsg && !savedToServer) {
      showInlineBanner(form, statusTarget, errorMsg, true, null);
      return;
    }

    showInlineBanner(
      form,
      statusTarget,
      savedToServer
        ? 'Enquiry saved! Click below if WhatsApp does not open automatically.'
        : 'Ready to connect on WhatsApp with Founder Shashank Pawar.',
      false,
      waUrl
    );
    form.reset();
    window.open(waUrl, '_blank', 'noopener');
  }

  function showInlineBanner(form, bannerId, text, isError, waUrl) {
    let banner = document.getElementById(bannerId);
    if (!banner) {
      banner = document.createElement('div');
      banner.id = bannerId;
      banner.style.cssText = 'margin-top:0.9rem;padding:0.85rem 1rem;border-radius:10px;font-size:0.9rem;line-height:1.45;';
      form.appendChild(banner);
    }
    banner.style.background = isError ? '#FEF2F2' : '#ECFDF5';
    banner.style.border = isError ? '1px solid #FECACA' : '1px solid #A7F3D0';
    banner.style.color = isError ? '#B91C1C' : '#065F46';
    banner.textContent = '';

    const msgSpan = document.createElement('span');
    msgSpan.textContent = text + ' ';
    banner.appendChild(msgSpan);

    if (waUrl) {
      const link = document.createElement('a');
      link.href = waUrl;
      link.target = '_blank';
      link.rel = 'noopener';
      link.textContent = 'Open WhatsApp Chat →';
      link.style.cssText = 'display:inline-block;margin-top:0.35rem;font-weight:700;color:#15803D;text-decoration:underline;';
      banner.appendChild(document.createElement('br'));
      banner.appendChild(link);
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    // Backdrop click & Escape key closes open modals
    ['consultationModal', 'demoModal'].forEach(id => {
      const modal = document.getElementById(id);
      if (modal) {
        modal.addEventListener('click', (e) => {
          if (e.target === modal) hideModal(modal);
        });
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        hideModal(document.getElementById('consultationModal'));
        hideModal(document.getElementById('demoModal'));
      }
    });

    // Consultation Modal Form Handler
    const consultForm = document.getElementById('consultationModalForm');
    if (consultForm) {
      consultForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const name = (document.getElementById('clientName')?.value || '').trim();
        const phoneRaw = (document.getElementById('clientPhone')?.value || '').replace(/\D/g, '');
        const serviceEl = document.getElementById('projectTypeSelect');
        const service = serviceEl ? serviceEl.options[serviceEl.selectedIndex].text : 'Project Consultation';
        const notes = (document.getElementById('clientNotes')?.value || '').trim();

        if (name.length < 2) {
          return showInlineBanner(consultForm, 'consultStatusBanner', 'Please enter your name or business name.', true, null);
        }
        if (phoneRaw.length < 10) {
          return showInlineBanner(consultForm, 'consultStatusBanner', 'Please enter a valid 10-digit WhatsApp/phone number.', true, null);
        }

        const fallbackWaText = `Hello Cloud Technologiess, I would like a consultation.\nName: ${name}\nPhone: ${phoneRaw.slice(-10)}\nService: ${service}${notes ? `\nNotes: ${notes}` : ''}`;
        await submitEnquiryPayload({
          form: consultForm,
          statusTarget: 'consultStatusBanner',
          fallbackWaText,
          payload: {
            name,
            phone: phoneRaw.slice(-10),
            service,
            message: notes,
            source: 'consultation-modal'
          }
        });
      });
    }

    // Demo Prototype Modal Form Handler
    const demoForm = document.getElementById('demoModalForm');
    if (demoForm) {
      demoForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const name = (document.getElementById('demoClientName')?.value || '').trim();
        const phoneRaw = (document.getElementById('demoClientPhone')?.value || '').replace(/\D/g, '');
        const industry = (document.getElementById('demoIndustrySelect')?.value || 'Custom Business').trim();
        const features = Array.from(demoForm.querySelectorAll('.demo-feature-chk:checked')).map(c => c.value);
        const notes = (document.getElementById('demoClientNotes')?.value || '').trim();

        if (name.length < 2) {
          return showInlineBanner(demoForm, 'demoStatusBanner', 'Please enter your name or business brand.', true, null);
        }
        if (phoneRaw.length < 10) {
          return showInlineBanner(demoForm, 'demoStatusBanner', 'Please enter a valid 10-digit WhatsApp number.', true, null);
        }

        const compiledMessage = [
          features.length ? `Features: ${features.join(', ')}` : '',
          notes ? `Notes: ${notes}` : ''
        ].filter(Boolean).join(' | ');

        const fallbackWaText = `Hello Cloud Technologiess, I would like to book a free demo website.\nName: ${name}\nPhone: ${phoneRaw.slice(-10)}\nIndustry: ${industry}${compiledMessage ? `\n${compiledMessage}` : ''}`;
        await submitEnquiryPayload({
          form: demoForm,
          statusTarget: 'demoStatusBanner',
          fallbackWaText,
          payload: {
            name,
            phone: phoneRaw.slice(-10),
            service: `Demo Website (${industry})`,
            message: compiledMessage,
            source: 'demo-modal'
          }
        });
      });
    }
  });
})();
