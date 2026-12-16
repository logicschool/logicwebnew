'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');
const {root} = require('./db');

const maxBytes = 5 * 1024 * 1024;
const types = {pdf: 'application/pdf', jpg: 'image/jpeg', png: 'image/png'};
const sizeError = 'Choose a CV of 5 MB or less.';
const formatError = 'Choose a valid PDF, JPG, JPEG or PNG file.';
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

async function readMultipart(req) {
  let form;
  try {
    const response = new Response(req.body, {headers: {'Content-Type': req.get('content-type')}});
    form = await response.formData();
  } catch {
    throw Error('Please select your CV again and retry.');
  }
  const fields = Object.create(null);
  const files = form.getAll('cv');
  if (files.length > 1) throw Error('Choose only one CV.');
  for (const [key, value] of form) {
    // An empty browser file control can decode as an empty string or an unnamed File.
    if (key === 'cv' && (value === '' || value instanceof File)) continue;
    if (typeof value !== 'string' || key === 'cv' || key in fields) throw Error('Please check the application fields.');
    fields[key] = value;
  }
  const file = files[0];
  return {fields, file: file instanceof File && (file.size || file.name) ? file : null};
}

async function validateFile(file) {
  if (file.size > maxBytes) throw Error(sizeError);
  const extension = path.extname(file.name).slice(1).toLowerCase().replace(/^jpeg$/, 'jpg');
  if (!file.size || !Object.hasOwn(types, extension) ||
      (file.type && file.type !== 'application/octet-stream' && types[extension] !== file.type)) throw Error(formatError);
  const bytes = Buffer.from(await file.arrayBuffer());
  if (extension === 'pdf') {
    const header = bytes.subarray(0, 10).toString('latin1');
    const trailer = bytes.subarray(-2048).toString('latin1');
    const xref = trailer.match(/startxref\s+(\d+)\s+%%EOF\s*$/);
    if (!/^%PDF-(?:1\.\d|2\.0)\s/.test(header) || !xref || Number(xref[1]) >= bytes.length) throw Error(formatError);
  } else {
    try {
      const image = sharp(bytes, {limitInputPixels: 25000000, failOn: 'error'});
      const meta = await image.metadata();
      if (meta.format !== (extension === 'jpg' ? 'jpeg' : 'png')) throw Error();
      await image.resize({width: 1, height: 1}).toBuffer();
    } catch {
      throw Error(formatError);
    }
  }
  return {bytes, extension};
}

// Use the submission UUID only. User-supplied filenames never become storage paths.
function filePath(id) {
  if (!uuid.test(id)) throw Error('Invalid application ID');
  return path.join(process.env.CV_STORAGE_DIR || path.join(root, 'data', 'private-cvs'), id);
}

async function save(id, bytes) {
  const destination = filePath(id);
  await fs.mkdir(path.dirname(destination), {recursive: true, mode: 0o700});
  const handle = await fs.open(destination, 'wx', 0o600);
  try {
    await handle.writeFile(bytes);
  } catch (error) {
    await remove(id);
    throw error;
  } finally {
    await handle.close();
  }
}

async function remove(id) {
  try {
    await fs.rm(filePath(id), {force: true});
  } catch (error) {
    console.error('Private CV cleanup failed', id, error.code);
  }
}

async function download(db, req, res) {
  res.set({'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox"});
  const {id} = req.params;
  if (!uuid.test(id)) return res.sendStatus(404);
  const {rows} = await db.query(
    "SELECT data->>'cvType' AS extension FROM contact_submissions WHERE kind='job-application' AND id=$1", [id]);
  const extension = rows[0]?.extension;
  if (!Object.hasOwn(types, extension)) return res.sendStatus(404);
  try {
    const file = await fs.readFile(filePath(id));
    return res.attachment('CV-' + id + '.' + extension).type(types[extension]).send(file);
  } catch (error) {
    if (error.code === 'ENOENT') return res.status(404).send('This CV is no longer available.');
    throw error;
  }
}

module.exports = {readMultipart, validateFile, download, save, remove, maxBytes, sizeError};
