'use strict';

document.querySelectorAll('form[data-job-application]').forEach(form => {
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
