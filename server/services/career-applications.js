'use strict';

const {randomUUID, createHash} = require('node:crypto');
const {esc} = require('./content');
const cvs = require('./application-cvs');

function applicationForm(job) {
  return `<details class="job-apply"><summary class="btn btn-green" aria-label="Apply for ${esc(job.title)}">Apply for this job</summary>
    <form class="contact-form" method="post" enctype="multipart/form-data" action="/api/job-application" data-job-application>
      <h3 id="apply-title-${esc(job.id)}">Apply for ${esc(job.title)}</h3>
      <input type="hidden" name="jobId" value="${esc(job.id)}">
      <label>Name<input required name="name" autocomplete="name" maxlength="150"></label>
      <label>Email<input required name="email" type="email" autocomplete="email" maxlength="200"></label>
      <label>Phone<input required name="phone" type="tel" autocomplete="tel" maxlength="25"></label>
      <label>Upload CV (optional)
        <input name="cv" type="file" accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png" aria-describedby="cv-help-${esc(job.id)}" data-max-bytes="${cvs.maxBytes}">
      </label>
      <small id="cv-help-${esc(job.id)}">PDF, JPG, JPEG or PNG · Maximum 5 MB</small>
      <label>CV or portfolio link (optional)<input name="portfolio" type="url" placeholder="https://" maxlength="2000"></label>
      <label>Message (optional)<textarea name="message" rows="3" maxlength="4000"></textarea></label>
      <label class="form-honeypot" aria-hidden="true">Leave this blank<input name="website" tabindex="-1" autocomplete="off"></label>
      <p class="sc-info">By submitting, you agree that Logic may contact you about your application. <a href="/privacy">Privacy policy</a>.</p>
      <button class="btn btn-yellow" type="submit">Submit application</button><p class="form-status" role="status"></p>
    </form></details>`;
}

function requirementsList(value = '') {
  const points = value.split(/\r?\n/)
    .map(line => line.trim().replace(/^(?:[•●]|[-*](?=\s)|\d+[.)](?=\s))\s*/, '').trim())
    .filter(Boolean);
  if (!points.length) return '';
  return `<section class="job-requirements"><h4>Requirements</h4><ul>${points.map(point => `<li>${esc(point)}</li>`).join('')}</ul></section>`;
}

function renderApplications($, rows) {
  const cards = $('[data-site-grid] [data-site-item]');
  const jobs = new Map(rows.map(job => [job.id, job]));
  for (const element of cards.toArray()) {
    const card = $(element);
    const job = jobs.get(card.attr('data-site-item'));
    if (job) card.find('.sc-card-body').append(requirementsList(job.requirements) + applicationForm(job));
  }
  if (cards.length) {
    $('[data-site-grid]').first().before('<h2 data-site-generated>Current vacancies</h2>');
    $('head').append('<script defer data-site-generated src="/assets/job-applications.js?v=cv-1"></script><link rel="stylesheet" data-site-generated href="/assets/job-applications.css?v=cv-1">');
  }
}

function parseApplication(input) {
  const fields = {jobId:100, name:150, email:200, phone:25, portfolio:2000, message:4000};
  const data = {};
  for (const [key, max] of Object.entries(fields)) {
    const value = input[key] ?? '';
    if (typeof value !== 'string' || value.length > max) throw Error('Please check the application fields.');
    data[key] = value.trim();
  }
  if (input.website || !/^[a-z0-9-]+$/.test(data.jobId)) throw Error('Please select a listed vacancy.');
  if (data.name.length < 2) throw Error('Please enter your name.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) throw Error('Please enter a valid email.');
  if (!/^\+?[\d ().-]+$/.test(data.phone) || !/^\d{7,15}$/.test(data.phone.replace(/\D/g, ''))) throw Error('Please enter a valid phone number.');
  if (data.portfolio) {
    const url = URL.parse(data.portfolio);
    if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw Error('Enter a full web link for your CV or portfolio.');
  }
  return data;
}

async function submitApplication(db, req, res, deliverLead) {
  const multipart = req.is('multipart/form-data');
  const asPage = req.is('application/x-www-form-urlencoded') || (multipart && req.accepts('json', 'html') === 'html');
  function reply(status, message) {
    if (asPage) {
      return res.status(status).type('html').send(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Job application | Logic</title><link rel="stylesheet" href="/assets/styles.css"><main class="section container"><h1>Job application</h1><p>${esc(message)}</p><a class="btn btn-green" href="/careers">Return to careers</a></main></html>`);
    }
    return res.status(status).json(status === 200 ? {ok:true, message} : {ok:false, error:message});
  }

  let data, cv;
  try {
    const {fields, file} = multipart ? await cvs.readMultipart(req) : {fields: req.body || {}};
    data = parseApplication(fields);
    if (file) cv = await cvs.validateFile(file);
    else if ('cv' in fields) throw Error('Please select the CV file again.');
  } catch (error) {
    return reply(error.message === cvs.sizeError ? 413 : 400, error.message);
  }

  const hash = createHash('sha256').update(JSON.stringify(['job-application', data]));
  const submissionId = randomUUID();
  if (cv) {
    hash.update(cv.bytes);
    data.cvType = cv.extension;
    const origin = process.env.PUBLIC_ORIGIN || 'http://127.0.0.1:' + (process.env.PORT || 8080);
    data.cvUrl = new URL('/admin/#cv=' + submissionId, origin).href;
    await cvs.save(submissionId, cv.bytes);
  }
  const key = hash.digest('hex');
  let result;
  try {
    result = await db.query(`
    WITH vacancy AS (
      SELECT data->>'title' AS title FROM website_content
      WHERE id=$1 AND data->>'kind'='careers' AND data->>'status'='published' FOR SHARE
    ), claim AS (
      INSERT INTO form_dedup_keys(key, expires_at)
      SELECT $2, now() + interval '2 minutes' FROM vacancy
      ON CONFLICT(key) DO UPDATE SET expires_at=EXCLUDED.expires_at
      WHERE form_dedup_keys.expires_at <= now() RETURNING key
    ), saved AS (
      INSERT INTO contact_submissions(id, kind, data, dedup_key, crm_status)
      SELECT $3, 'job-application', $4::jsonb || jsonb_build_object('position', vacancy.title),
             claim.key, 'pending' FROM vacancy CROSS JOIN claim RETURNING id, data
    )
    SELECT vacancy.title, saved.id, saved.data FROM vacancy LEFT JOIN saved ON true`, [data.jobId, key, submissionId, JSON.stringify({...data, source:'Website Careers', page:'/careers', formType:'Job application'})]);
  } catch (error) {
    if (cv) await cvs.remove(submissionId);
    throw error;
  }
  if (cv && !result.rows[0]?.id) await cvs.remove(submissionId);
  if (!result.rows.length) return reply(409, 'This vacancy is closed. Please check the current openings.');
  const {id, data: application, title} = result.rows[0];
  if (id) await deliverLead('job-application', application, id);
  return reply(200, 'Your application for ' + title + ' has been received.');
}

module.exports = {renderApplications, submitApplication};
