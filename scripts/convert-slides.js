#!/usr/bin/env node
/**
 * FOCITSA Knowledge Base — Build-Time LibreOffice Slide Converter
 *
 * Incrementally converts new/modified .ppt and .pptx files in public/manifest.json
 * to PDF using headless LibreOffice, uploads them to the rolling GitHub Release
 * `converted-slides`, and records `convertedPdf` metadata in manifest.json without
 * committing any binary PDFs to Git.
 */

'use strict';

try {
  require('dotenv').config();
} catch (_) {
  // dotenv optional in CI
}

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { google } = require('googleapis');

const RELEASE_TAG = 'converted-slides';
const SLIDE_EXTS = new Set(['PPT', 'PPTX']);
const SAFE_DRIVE_ID_RE = /^[a-zA-Z0-9_-]{10,64}$/;

function isSlideConversionNeeded(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const ext = String(entry.fileExt || '').toUpperCase();
  if (!SLIDE_EXTS.has(ext)) return false;
  if (!SAFE_DRIVE_ID_RE.test(String(entry.fileId || ''))) return false;
  const conv = entry.convertedPdf;
  if (!conv || !conv.id || !conv.url || !Number.isSafeInteger(conv.fileSize) || conv.fileSize <= 0) {
    return true;
  }
  if (!conv.sourceModifiedTime || conv.sourceModifiedTime !== entry.uploadedAt) {
    return true;
  }
  return false;
}

function findPendingSlides(manifest) {
  if (!Array.isArray(manifest)) return [];
  return manifest.filter(isSlideConversionNeeded);
}

function computeManifestHash(entries) {
  return crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex').slice(0, 12);
}

function resolveGitHubRepo() {
  if (process.env.GITHUB_REPOSITORY && /^[^/]+\/[^/]+$/.test(process.env.GITHUB_REPOSITORY)) {
    return process.env.GITHUB_REPOSITORY;
  }
  try {
    const remote = execFileSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf-8' }).trim();
    const match = remote.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/i);
    if (match) return match[1];
  } catch (_) {
    // Ignore
  }
  return null;
}

function hasLibreOffice() {
  try {
    execFileSync('soffice', ['--version'], { stdio: 'ignore' });
    return true;
  } catch (_) {
    return false;
  }
}

function ensureReleaseExists(repo) {
  try {
    execFileSync('gh', ['release', 'view', RELEASE_TAG, '--repo', repo], { stdio: 'ignore' });
  } catch (_) {
    execFileSync(
      'gh',
      [
        'release',
        'create',
        RELEASE_TAG,
        '--repo',
        repo,
        '--title',
        'Converted Slide Decks (PDF)',
        '--notes',
        'Automated headless LibreOffice PDF conversions for in-browser reading.',
      ],
      { stdio: 'inherit' }
    );
  }
}

async function createDriveClient() {
  let auth;
  if (process.env.GOOGLE_SA_KEY) {
    auth = new google.auth.GoogleAuth({
      credentials: JSON.parse(process.env.GOOGLE_SA_KEY),
      scopes: ['https://www.googleapis.com/auth/drive.readonly'],
    });
  } else {
    auth = new google.auth.GoogleAuth({
      scopes: ['https://www.googleapis.com/auth/drive.readonly'],
    });
  }
  return google.drive({ version: 'v3', auth });
}

async function main() {
  const publicDir = path.join(__dirname, '..', 'public');
  const manifestPath = path.join(publicDir, 'manifest.json');
  const versionPath = path.join(publicDir, 'manifest.version.json');

  if (!fs.existsSync(manifestPath)) {
    console.log('ℹ public/manifest.json not found — skipping slide conversion.');
    return;
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
  const pending = findPendingSlides(manifest);

  if (pending.length === 0) {
    console.log('✅ All .ppt/.pptx slide decks already have up-to-date converted PDFs.');
    return;
  }

  if (!hasLibreOffice()) {
    console.warn(`⚠ LibreOffice (soffice) is not installed; skipping conversion of ${pending.length} slide deck(s).`);
    return;
  }

  const repo = resolveGitHubRepo();
  if (!repo) {
    throw new Error('Could not resolve GITHUB_REPOSITORY for GitHub Release upload.');
  }

  console.log(`🎞 Converting ${pending.length} slide deck(s) to PDF via LibreOffice…`);
  ensureReleaseExists(repo);

  const drive = await createDriveClient();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'focitsa-slides-'));
  let convertedCount = 0;

  try {
    for (const entry of pending) {
      const extLower = String(entry.fileExt || 'pptx').toLowerCase();
      const inputPath = path.join(tmpDir, `${entry.fileId}.${extLower}`);
      const pdfPath = path.join(tmpDir, `${entry.fileId}.pdf`);

      try {
        console.log(`  ↓ Downloading ${entry.fileName} (${entry.fileId})…`);
        const res = await drive.files.get(
          { fileId: entry.fileId, alt: 'media', supportsAllDrives: true },
          { responseType: 'arraybuffer' }
        );
        fs.writeFileSync(inputPath, Buffer.from(res.data));

        console.log(`  ⚙ Converting ${entry.fileName} to PDF…`);
        execFileSync(
          'soffice',
          ['--headless', '--convert-to', 'pdf', '--outdir', tmpDir, inputPath],
          { stdio: 'inherit', timeout: 60000 }
        );

        if (!fs.existsSync(pdfPath)) {
          throw new Error(`Expected converted PDF not found at ${pdfPath}`);
        }
        const pdfStat = fs.statSync(pdfPath);
        if (pdfStat.size <= 0) {
          throw new Error(`Converted PDF is empty for ${entry.fileName}`);
        }

        console.log(`  ↑ Uploading ${entry.fileId}.pdf (${(pdfStat.size / 1024).toFixed(1)} KB) to ${RELEASE_TAG}…`);
        execFileSync(
          'gh',
          ['release', 'upload', RELEASE_TAG, pdfPath, '--repo', repo, '--clobber'],
          { stdio: 'inherit' }
        );

        entry.convertedPdf = {
          id: `pdf-${entry.fileId}`,
          url: `https://github.com/${repo}/releases/download/${RELEASE_TAG}/${entry.fileId}.pdf`,
          fileSize: pdfStat.size,
          sourceModifiedTime: entry.uploadedAt || null,
        };
        convertedCount += 1;
        console.log(`  ✔ Converted & linked ${entry.fileName}`);
      } catch (err) {
        console.warn(`  ⚠ Failed to convert ${entry.fileName} (${entry.fileId}): ${err.message}`);
      } finally {
        try { if (fs.existsSync(inputPath)) fs.unlinkSync(inputPath); } catch (_) { }
        try { if (fs.existsSync(pdfPath)) fs.unlinkSync(pdfPath); } catch (_) { }
      }
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) { }
  }

  if (convertedCount > 0) {
    const hash = computeManifestHash(manifest);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8');
    fs.writeFileSync(
      versionPath,
      JSON.stringify(
        {
          hash,
          count: manifest.length,
          generatedAt: new Date().toISOString(),
        },
        null,
        2
      ),
      'utf-8'
    );
    console.log(`✅ Updated manifest.json with ${convertedCount} converted slide PDF(s) (hash: ${hash}).`);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('❌ Slide conversion error:', err);
    process.exit(1);
  });
}

module.exports = {
  RELEASE_TAG,
  isSlideConversionNeeded,
  findPendingSlides,
  computeManifestHash,
};
