'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const source = fs.readFileSync(path.join(__dirname, '../js/report-export.js'), 'utf8');
const proxySource = fs.readFileSync(path.join(__dirname, '../supabase/functions/filebeam-image/index.ts'), 'utf8');
const metrics = { downloads: [], excelRows: 0, excelMerges: 0, excelImages: 0, powerpointFiles: [], slides: 0, shapes: 0, fetches: 0, warnings: 0, frozenRows: 0, styledHeader: false, weekendFormat: '' };

class FakeSheet {
  constructor(options) { this.rows = new Map(); this.images = []; this.columns = []; this.merges = 0; this.views = options.views; }
  getRow(index) {
    if (!this.rows.has(index)) {
      const row = { height: 0, cells: new Map(), getCell: col => {
        if (!row.cells.has(col)) row.cells.set(col, {});
        return row.cells.get(col);
      }, eachCell: (options, callback) => {
        const cb = typeof options === 'function' ? options : callback;
        for (let i = 1; i <= this.columns.length; i++) cb(row.getCell(i));
      } };
      this.rows.set(index, row);
    }
    return this.rows.get(index);
  }
  mergeCells() { this.merges++; }
  getColumn(index) { return this.columns[index - 1]; }
  addImage(id, placement) { this.images.push({ id, placement }); }
  set pageSetup(value) { this.page = value; }
}
class FakeWorkbook {
  constructor() { this.images = []; this.xlsx = { writeBuffer: async () => {
    metrics.excelRows = this.sheet.rows.size; metrics.excelMerges = this.sheet.merges; metrics.excelImages = this.sheet.images.length;
    metrics.frozenRows = this.sheet.views[0].ySplit;
    metrics.styledHeader = Boolean(this.sheet.rows.get(1).getCell(1).fill);
    metrics.weekendFormat = this.sheet.rows.get(2)?.getCell(4).numFmt || '';
    return new Uint8Array([80, 75, 3, 4]);
  } }; }
  addWorksheet(name, options) { this.sheet = new FakeSheet(options); return this.sheet; }
  addImage(image) { assert.equal(image.extension, 'png', 'Excel embeds normalized PNG images'); this.images.push(image); return this.images.length - 1; }
}
class FakePptx {
  constructor() { this.slides = []; }
  addSlide() { const slide = { items: [], addText(text, opts) { assert.ok(text); assert.ok(opts.w > 0 && opts.h > 0); assert.ok(opts.x >= 0 && opts.y >= 0); assert.ok(opts.x + opts.w <= 13.34 && opts.y + opts.h <= 7.51, 'shape outside slide bounds'); this.items.push({ type: 'text', text }); metrics.shapes++; }, addImage(opts) { assert.ok(opts.data?.startsWith('data:image/png;base64,'), 'PPT embeds normalized PNG base64'); assert.ok(opts.w > 0 && opts.h > 0); this.items.push({ type: 'image' }); metrics.shapes++; } }; this.slides.push(slide); metrics.slides++; return slide; }
  async writeFile({ fileName }) { metrics.powerpointFiles.push(fileName); }
}
const fakeDocument = {
  body: { appendChild() {}, removeChild() {} },
  createElement(name) {
    if (name === 'a') return { click() { metrics.downloads.push({ name: this.download, type: this.href }); }, remove() {} };
    if (name === 'canvas') return { width: 0, height: 0, getContext: () => ({ fillRect() {}, drawImage() {} }), toDataURL: type => `data:${type};base64,aGVsbG8=` };
    throw new Error(`Unexpected element ${name}`);
  }
};
const fakeURL = { createObjectURL: () => 'blob:test', revokeObjectURL() {} };
const context = {
  window: { ExcelJS: { Workbook: FakeWorkbook }, PptxGenJS: FakePptx }, document: fakeDocument,
  URL: fakeURL, Blob, AbortController, setTimeout, clearTimeout, Math, Map, Set, Promise, Date,
  createImageBitmap: async () => ({ width: 640, height: 480, close() {} }),
  console: { warn() { metrics.warnings++; } },
  fetch: async (url, options = {}) => {
    metrics.fetches++;
    metrics.lastFetch = { url, headers: options.headers || {} };
    if (url.includes('slow')) return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    if (url.includes('404')) return { ok: false, status: 404 };
    return { ok: true, headers: { get: () => '100' }, blob: async () => new Blob(['imagebytes'], { type: 'image/png' }) };
  }
};
context.window.window = context.window;
vm.createContext(context);
vm.runInContext(source, context);
const api = context.window.ReportExport;
const mkReport = (id, evidences = []) => ({ id, team: 'Plataforma', role: 'Backend', member: `Persona ${id}`, weekend: 'sáb 5 dic 2026', title: `Reporte ${id}`, description: 'avance '.repeat(40), status: 'Aprobado', comment: '', created_at: '2026-12-05T12:00:00Z', createdLabel: '05/12/2026 07:00', evidences });
test('exportadores mantienen formato, recuperan imágenes fallidas y resisten carga simulada', async () => {
  const regular = [mkReport(1, [{ url: 'https://images.test/ok.png', file_name: 'evidencia.png' }])];
  await api.excel({ reports: regular, filename: 'smoke.xlsx' });
  assert.equal(metrics.downloads[0].name, 'smoke.xlsx');
  assert.equal(metrics.excelImages, 1, 'Excel embedded one image');
  assert.equal(metrics.frozenRows, 1, 'Excel freezes the column headers');
  assert.ok(metrics.styledHeader, 'Excel styles its header row');
  assert.match(metrics.weekendFormat, /dd mmm yyyy/, 'Excel writes weekend as a formatted date');

  await api.excel({ reports: [mkReport(8, [{
    url: 'https://files.filebeam.xyz/stored.png',
    fetchUrl: 'https://project.supabase.co/functions/v1/filebeam-image?evidence_id=123',
    accessToken: 'user-jwt', apiKey: 'public-anon-key'
  }])], filename: 'proxy.xlsx' });
  assert.match(metrics.lastFetch.url, /functions\/v1\/filebeam-image/, 'FileBeam bytes go through the authorized proxy');
  assert.equal(metrics.lastFetch.headers.Authorization, 'Bearer user-jwt');
  assert.equal(metrics.lastFetch.headers.apikey, 'public-anon-key');

  await api.powerpoint({ reports: regular, title: 'Informe', periodLabel: 'Semana', generated: 'Hoy', filename: 'smoke.pptx', roles: 'Backend' });
  assert.equal(metrics.powerpointFiles[0], 'smoke.pptx');
  assert.ok(metrics.slides >= 2, 'PowerPoint has cover and report slide');

  const beforePpt = metrics.powerpointFiles.length;
  await api.powerpoint({ reports: [mkReport(9, [{ url: 'https://images.test/404.png' }])], title: 'Fallback', periodLabel: 'Semana', generated: 'Hoy', filename: 'fallback.pptx', roles: 'Backend' });
  assert.equal(metrics.powerpointFiles.length, beforePpt + 1, '404 does not block PowerPoint');

  const longTextReport = mkReport(10);
  longTextReport.description = 'descripción larga '.repeat(300);
  const slideCountBeforeLong = metrics.slides;
  await api.powerpoint({ reports: [longTextReport], title: 'Continuación', periodLabel: 'Semana', generated: 'Hoy', filename: 'long.pptx', roles: 'Backend' });
  assert.ok(metrics.slides >= slideCountBeforeLong + 3, 'long descriptions use continuation slides');

  const pptStress = Array.from({ length: 500 }, (_, i) => mkReport(i));
  const slideCountBeforeStress = metrics.slides, pptStressStart = Date.now();
  await api.powerpoint({ reports: pptStress, title: 'Stress', periodLabel: 'Historial', generated: 'Hoy', filename: 'stress.pptx', roles: 'Backend' });
  const pptStressElapsed = Date.now() - pptStressStart;
  assert.equal(metrics.slides - slideCountBeforeStress, 501, '500 reports produce cover plus 500 report slides');

  await api.excel({ reports: [mkReport(2, [{ url: 'https://images.test/404.png' }])], filename: 'fallback.xlsx' });
  assert.equal(metrics.downloads.at(-1).name, 'fallback.xlsx', '404 does not block Excel');
  assert.equal(metrics.excelImages, 0, 'invalid image is skipped in the new workbook');

  const stress = Array.from({ length: 300 }, (_, i) => mkReport(i, Array.from({ length: 10 }, (_, j) => ({ url: `https://images.test/${i}-${j}.png`, file_name: `ev-${j}.png` }))));
  const start = Date.now();
  await api.excel({ reports: stress, filename: 'stress.xlsx' });
  const elapsed = Date.now() - start;
  assert.equal(metrics.excelImages, 3000, 'stress export embedded all valid mock images');
  assert.equal(metrics.downloads.at(-1).name, 'stress.xlsx');

  const timeoutStart = Date.now();
  await api.excel({ reports: [mkReport(3, [{ url: 'https://images.test/slow.png' }])], filename: 'timeout.xlsx' });
  const timeoutElapsed = Date.now() - timeoutStart;
  assert.equal(metrics.downloads.at(-1).name, 'timeout.xlsx', 'timeout fallback still downloads workbook');
  assert.ok(timeoutElapsed >= 8500 && timeoutElapsed < 12000, `timeout bounded near 9s (measured ${timeoutElapsed}ms)`);
  assert.ok(metrics.warnings >= 3, 'fallos de imágenes quedan registrados');
});

test('exportador aislado no llama a Supabase y conserva la lectura como única fuente', () => {
  assert.doesNotMatch(source, /\bsb\s*\./, 'el módulo exportador no invoca el cliente Supabase');
  assert.match(source, /createImageBitmap/, 'valida y normaliza los bytes recibidos');
  assert.match(source, /MAX_IMAGE_WAIT_MS/, 'pone límite a la espera por imagen');
  assert.match(source, /workbook\.addImage/, 'Excel incrusta las imágenes');
  assert.match(source, /slide\.addImage\(\{ data:/, 'PowerPoint incrusta las imágenes base64');
  assert.match(source, /writeFile\(\{ fileName: filename \}\)/, 'PowerPoint genera el pptx');
  assert.match(proxySource, /from\('evidences'\)\.select\('file_path'\)/, 'el proxy consulta la evidencia bajo RLS');
  assert.doesNotMatch(proxySource, /\.insert\(|\.update\(|\.upsert\(|\.delete\(/, 'el proxy no escribe en Supabase');
  assert.doesNotMatch(proxySource, /SUPABASE_SERVICE_ROLE_KEY/, 'el proxy no eleva permisos con service role');
});
