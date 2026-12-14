import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import multer from 'multer';
import { config } from '../config.js';
import { badRequest } from './errors.js';

const DOC_TYPES = { 'application/pdf': '.pdf', 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };
const IMAGE_TYPES = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };

export const dealerDir = (dealerId) => path.join(config.uploadDir, 'dealers', dealerId);

function diskUpload(allowed, maxBytes) {
  return multer({
    storage: multer.diskStorage({
      destination: async (req, file, cb) => {
        try {
          const dir = dealerDir(req.params.id);
          await fs.mkdir(dir, { recursive: true });
          cb(null, dir);
        } catch (err) {
          cb(err);
        }
      },
      // Stored names are random; the original name is kept only in the database.
      filename: (req, file, cb) => cb(null, crypto.randomBytes(16).toString('hex') + allowed[file.mimetype]),
    }),
    limits: { fileSize: maxBytes, files: 1 },
    fileFilter: (req, file, cb) =>
      allowed[file.mimetype] ? cb(null, true) : cb(badRequest('Only PDF, JPG, PNG or WebP files are accepted.')),
  });
}

export const documentUpload = diskUpload(DOC_TYPES, 10 * 1024 * 1024);
export const photoUpload = diskUpload(IMAGE_TYPES, 3 * 1024 * 1024);

export const spreadsheetUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) =>
    /\.xlsx$/i.test(file.originalname) ? cb(null, true) : cb(badRequest('Upload an .xlsx spreadsheet.')),
});

/** Confirms the file content matches its declared type; deletes the file and throws if not. */
export async function assertFileSignature(file) {
  const handle = await fs.open(file.path, 'r');
  const head = Buffer.alloc(12);
  await handle.read(head, 0, 12, 0);
  await handle.close();
  const is = {
    'application/pdf': head.subarray(0, 5).toString('latin1') === '%PDF-',
    'image/jpeg': head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff,
    'image/png': head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    'image/webp': head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP',
  };
  if (!is[file.mimetype]) {
    await removeFile(file.path);
    throw badRequest('The file content does not match its type.');
  }
}

export const removeFile = (filePath) => fs.rm(filePath, { force: true });
