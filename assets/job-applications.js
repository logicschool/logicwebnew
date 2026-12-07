'use strict';

document.querySelectorAll('form[data-job-application]').forEach(form => {
  const details = form.closest('details');
  if (details && typeof HTMLDialogElement !== 'undefined' && HTMLDialogElement.prototype.showModal) {
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'btn btn-green job-apply-trigger';
    trigger.textContent = 'Apply for this job';
    const heading = form.querySelector('h3');
    trigger.setAttribute('aria-label', heading.textContent);
    trigger.setAttribute('aria-haspopup', 'dialog');

    const dialog = document.createElement('dialog');
    dialog.className = 'job-application-dialog';
    dialog.setAttribute('aria-labelledby', heading.id);
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'job-dialog-close';
    close.textContent = 'Close';
    close.addEventListener('click', () => dialog.close());
    dialog.append(close, form);
    document.body.append(dialog);
    details.replaceWith(trigger);
    trigger.addEventListener('click', () => {
      dialog.showModal();
      form.elements.name.focus();
    });
    dialog.addEventListener('close', () => trigger.focus());
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const button = form.querySelector('[type="submit"]');
    if (button.disabled) return;
    const status = form.querySelector('[role="status"]');
    button.disabled = true;
    status.textContent = 'Sending application…';
    try {
      const response = await fetch(form.action, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(Object.fromEntries(new FormData(form)))
      });
      const result = await response.json();
      if (!response.ok || !result.ok) {
        status.textContent = result.error || 'Please check your application and try again.';
        return;
      }
      form.reset();
      status.textContent = result.message;
    } catch {
      status.textContent = 'We could not confirm receipt. Please try again.';
    } finally {
      button.disabled = false;
    }
  });
});
