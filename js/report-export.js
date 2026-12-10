/* Exportadores de reportes. No consulta ni modifica Supabase. */
(() => {
  const imageCache = new Map();
  const MAX_IMAGE_WAIT_MS = 9000;
  const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
  const COLORS = { navy: '1E3A5F', blue: '2563EB', pale: 'EAF1FB', ink: '243247', muted: '64748B', line: 'D9E2EF', white: 'FFFFFF' };

  function download(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function loadImage(source) {
    const evidence = typeof source === 'string' ? { url: source } : source;
    if (!evidence?.url) return null;
    const url = evidence.fetchUrl || evidence.url;
    const cacheKey = `${url}|${evidence.accessToken || ''}`;
    if (!imageCache.has(cacheKey)) imageCache.set(cacheKey, fetchAndNormalizeImage(url, evidence.accessToken, evidence.apiKey, evidence.url));
    return imageCache.get(cacheKey);
  }

  async function fetchAndNormalizeImage(url, accessToken, apiKey, originalUrl) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), MAX_IMAGE_WAIT_MS);
    let bitmap;
    try {
      const headers = { ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}), ...(apiKey ? { apikey: apiKey } : {}) };
      const response = await fetch(url, { mode: 'cors', headers, signal: controller.signal, cache: 'force-cache' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const contentLength = Number(response.headers.get('content-length') || 0);
      if (contentLength > MAX_IMAGE_BYTES) throw new Error('La imagen supera el tamaño permitido para exportación');
      const blob = await response.blob();
      if (!blob.size || blob.size > MAX_IMAGE_BYTES || !blob.type.startsWith('image/')) throw new Error('Contenido de imagen inválido');
      bitmap = await createImageBitmap(blob);
      if (!bitmap.width || !bitmap.height) throw new Error('Imagen sin dimensiones válidas');
      const canvas = document.createElement('canvas');
      const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext('2d');
      if (!context) throw new Error('No se pudo preparar la imagen');
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      return { data: canvas.toDataURL('image/png'), width: canvas.width, height: canvas.height, extension: 'png' };
    } catch (error) {
      throw new Error(`No se pudo cargar ${originalUrl || url}: ${error instanceof Error ? error.message : error}`);
    } finally {
      bitmap?.close?.();
      clearTimeout(timeout);
    }
  }

  function fitImage(image, x, y, boxW, boxH) {
    const scale = Math.min(boxW / image.width, boxH / image.height);
    const w = image.width * scale, h = image.height * scale;
    return { x: x + (boxW - w) / 2, y: y + (boxH - h) / 2, w, h };
  }

  function splitText(text, limit) {
    const remaining = String(text || 'Sin descripción.').trim();
    const pages = [];
    let rest = remaining;
    while (rest.length > limit) {
      let cut = rest.lastIndexOf('\n', limit);
      if (cut < limit * 0.55) cut = rest.lastIndexOf(' ', limit);
      if (cut < limit * 0.55) cut = limit;
      pages.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) pages.push(rest);
    return pages.length ? pages : ['Sin descripción.'];
  }

  function safeFilenamePart(value) {
    return String(value || '').replace(/[^a-z0-9_-]+/gi, '_').replace(/^_+|_+$/g, '') || 'historial';
  }

  async function buildExcel({ reports, filename }) {
    if (!window.ExcelJS?.Workbook) throw new Error('No cargó ExcelJS. Recarga la página e inténtalo de nuevo.');
    const workbook = new window.ExcelJS.Workbook();
    workbook.creator = 'ClassControl';
    workbook.created = new Date();
    const sheet = workbook.addWorksheet('Reportes', { views: [{ state: 'frozen', ySplit: 1 }] });
    sheet.columns = [
      { header: 'Equipo', key: 'team', width: 22 }, { header: 'Rol al entregar', key: 'role', width: 25 },
      { header: 'Integrante', key: 'member', width: 25 }, { header: 'Fin de semana', key: 'weekend', width: 17 },
      { header: 'Título', key: 'title', width: 30 }, { header: 'Descripción', key: 'description', width: 52 },
      { header: 'Estado', key: 'status', width: 16 }, { header: 'Comentario fullstack', key: 'comment', width: 38 },
      { header: 'Entregado', key: 'created', width: 22 }, { header: 'Evidencia 1', key: 'evidence1', width: 19 },
      { header: 'Evidencia 2', key: 'evidence2', width: 19 }
    ];
    const header = sheet.getRow(1);
    header.height = 30;
    header.eachCell(cell => {
      cell.font = { bold: true, color: { argb: `FF${COLORS.white}` }, size: 11 };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${COLORS.navy}` } };
      cell.alignment = { vertical: 'middle', wrapText: true };
      cell.border = { bottom: { style: 'medium', color: { argb: `FF${COLORS.blue}` } } };
    });

    let nextRow = 2, skippedImages = 0;
    for (const report of reports) {
      const available = (report.evidences || []).filter(e => e.url);
      const loaded = await Promise.all(available.map(async evidence => {
        try { return { evidence, image: await loadImage(evidence) }; }
        catch (error) { console.warn('Se omitió una evidencia durante la exportación:', error); return { evidence, image: null }; }
      }));
      const usable = loaded.filter(item => item.image);
      skippedImages += Math.max(report.expectedEvidenceCount || 0, (report.evidences || []).length) - usable.length;
      const descriptionRows = Math.ceil(String(report.description || '').length / 180);
      const commentRows = Math.ceil(String(report.comment || '').length / 180);
      const titleRows = Math.ceil(String(report.title || '').length / 50);
      const slots = Math.max(1, Math.ceil(usable.length / 2), descriptionRows, commentRows, titleRows);
      const first = nextRow, last = first + slots - 1;
      for (let col = 1; col <= 9; col++) if (last > first) sheet.mergeCells(first, col, last, col);
      const row = sheet.getRow(first);
      const created = new Date(report.created_at);
      [report.team, report.role, report.member, report.weekendDate || report.weekend, report.title, report.description || '', report.status,
        report.comment || '', Number.isNaN(created.getTime()) ? '' : created].forEach((value, i) => { row.getCell(i + 1).value = value; });
      row.getCell(4).numFmt = 'ddd, dd mmm yyyy';
      row.getCell(9).numFmt = 'dd/mm/yyyy hh:mm';
      for (let r = first; r <= last; r++) {
        const current = sheet.getRow(r);
        current.height = 58;
        current.eachCell({ includeEmpty: true }, cell => {
          cell.alignment = { vertical: 'middle', wrapText: true };
          cell.border = { bottom: { style: 'hair', color: { argb: `FF${COLORS.line}` } } };
          if (first % 2 === 0) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${COLORS.pale}` } };
        });
      }
      usable.forEach(({ image }, index) => {
        const rowIndex = first + Math.floor(index / 2), col = 9 + (index % 2);
        const imageId = workbook.addImage({ base64: image.data, extension: image.extension });
        sheet.addImage(imageId, { tl: { col, row: rowIndex - 1, colOff: 6, rowOff: 5 }, ext: { width: 118, height: 66 } });
      });
      if (!usable.length && ((report.expectedEvidenceCount || 0) > 0 || available.length)) row.getCell(10).value = 'Evidencia no disponible';
      nextRow = last + 1;
    }
    const widthRules = [
      [8, 28, 22], [9, 28, 22], [10, 28, 22], [17, 22, 17], [12, 40, 26],
      [24, 60, 42], [10, 20, 14], [15, 48, 32], [18, 22, 20]
    ];
    widthRules.forEach(([min, max, headerWidth], index) => {
      const values = reports.map(report => String([
        report.team, report.role, report.member, report.weekend, report.title, report.description,
        report.status, report.comment, report.createdLabel
      ][index] || '').split('\n').reduce((longest, line) => Math.max(longest, line.length), 0));
      sheet.getColumn(index + 1).width = Math.max(min, Math.min(max, Math.max(headerWidth, ...values) + 2));
    });
    sheet.pageSetup = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 };
    const buffer = await workbook.xlsx.writeBuffer();
    download(new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), filename);
    return { skippedImages };
  }

  async function buildPowerpoint({ reports, title, periodLabel, generated, filename, roles }) {
    const Pptx = window.pptxgen || window.PptxGenJS;
    if (!Pptx) throw new Error('No cargó PptxGenJS. Recarga la página e inténtalo de nuevo.');
    const ppt = new Pptx();
    ppt.layout = 'LAYOUT_WIDE';
    ppt.author = 'ClassControl';
    ppt.subject = title;
    ppt.title = title;
    const cover = ppt.addSlide();
    cover.background = { color: 'F5F7FB' };
    cover.addText('CLASSCONTROL  /  INFORME DE TRABAJO', { x: 0.7, y: 0.8, w: 11.9, h: 0.4, fontSize: 14, bold: true, color: COLORS.blue, margin: 0 });
    cover.addText(title, { x: 0.7, y: 1.55, w: 11.8, h: 1, fontSize: 30, bold: true, color: COLORS.navy, breakLine: false, margin: 0.03 });
    cover.addText(`${periodLabel}\nGenerado: ${generated}\n${reports.length} reportes · ${new Set(reports.map(r => r.member)).size} integrantes`, { x: 0.75, y: 3, w: 11, h: 1.35, fontSize: 18, color: COLORS.ink, breakLine: false, margin: 0.03, valign: 'mid' });
    cover.addText(`Roles incluidos: ${roles}`, { x: 0.75, y: 5.1, w: 11.8, h: 0.9, fontSize: 14, color: COLORS.muted, breakLine: false, margin: 0.03, valign: 'top' });

    let skippedImages = 0;
    for (const report of reports) {
      const resolved = await Promise.all((report.evidences || []).filter(e => e.url).map(async evidence => {
        try { return { evidence, image: await loadImage(evidence) }; }
        catch (error) { console.warn('Se omitió una evidencia durante la exportación:', error); return { evidence, image: null }; }
      }));
      const images = resolved.filter(item => item.image);
      skippedImages += Math.max(report.expectedEvidenceCount || 0, (report.evidences || []).length) - images.length;
      const descriptionPages = splitText(report.description, images.length ? 700 : 1500);
      const commentPages = report.comment ? splitText(report.comment, 130) : [];
      const hasMissingImages = (report.expectedEvidenceCount || 0) > images.length;
      const slide = ppt.addSlide();
      slide.addText('CLASSCONTROL  /  REPORTE', { x: 0.55, y: 0.25, w: 12.1, h: 0.28, fontSize: 10, bold: true, color: COLORS.blue, margin: 0 });
      slide.addText(report.title, { x: 0.55, y: 0.68, w: 12.1, h: 0.6, fontSize: 23, bold: true, color: COLORS.navy, breakLine: false, margin: 0.02, valign: 'mid' });
      slide.addText(`${report.member} · ${report.role} · ${report.team}\n${report.weekend} · ${report.createdLabel} · ${report.status}`, { x: 0.58, y: 1.38, w: 12, h: 0.62, fontSize: 11, color: COLORS.muted, breakLine: false, margin: 0.02, valign: 'mid' });
      const textW = images.length || hasMissingImages ? 6.05 : 12.1;
      slide.addText(descriptionPages[0], { x: 0.58, y: 2.2, w: textW, h: 4.2, fontSize: 14, color: COLORS.ink, breakLine: false, margin: 0.06, valign: 'top', paraSpaceAfterPt: 5 });
      if (images.length) {
        const image = images[0];
        slide.addImage({ data: image.image.data, ...fitImage(image.image, 7, 2.2, 5.55, 3.8), altText: image.evidence.file_name || 'Evidencia' });
        slide.addText(image.evidence.file_name || 'Evidencia adjunta', { x: 7, y: 6.12, w: 5.55, h: 0.28, fontSize: 9, color: COLORS.muted, margin: 0 });
      } else if (hasMissingImages || (report.evidences || []).some(e => e.url)) {
        slide.addText('Evidencia no disponible para incrustar.', { x: 7, y: 2.25, w: 5.4, h: 0.5, fontSize: 12, italic: true, color: COLORS.muted, margin: 0.02 });
      }
      if (commentPages.length === 1) slide.addText(`Comentario de revisión: ${commentPages[0]}`, { x: 0.58, y: 6.7, w: 12, h: 0.42, fontSize: 10, color: COLORS.muted, breakLine: false, margin: 0.02 });
      for (let page = 1; page < descriptionPages.length; page++) {
        const continuation = ppt.addSlide();
        continuation.addText(`Continuación · ${report.title}`, { x: 0.55, y: 0.3, w: 12.2, h: 0.45, fontSize: 17, bold: true, color: COLORS.navy, breakLine: false, margin: 0.02 });
        continuation.addText(`${report.member} · ${report.weekend}`, { x: 0.58, y: 0.88, w: 12, h: 0.32, fontSize: 10, color: COLORS.muted, margin: 0.02 });
        continuation.addText(descriptionPages[page], { x: 0.58, y: 1.45, w: 12.05, h: 5.75, fontSize: 14, color: COLORS.ink, breakLine: false, margin: 0.06, valign: 'top', paraSpaceAfterPt: 5 });
      }
      for (let page = 0; page < commentPages.length; page++) {
        if (commentPages.length === 1) break;
        const review = ppt.addSlide();
        review.addText(`Revisión fullstack · ${report.title}`, { x: 0.55, y: 0.3, w: 12.2, h: 0.45, fontSize: 17, bold: true, color: COLORS.navy, breakLine: false, margin: 0.02 });
        review.addText(`${report.member} · ${report.weekend}`, { x: 0.58, y: 0.88, w: 12, h: 0.32, fontSize: 10, color: COLORS.muted, margin: 0.02 });
        review.addText(commentPages[page], { x: 0.58, y: 1.45, w: 12.05, h: 5.75, fontSize: 14, color: COLORS.ink, breakLine: false, margin: 0.06, valign: 'top' });
      }
      for (let offset = 1; offset < images.length; offset += 4) {
        const gallery = ppt.addSlide();
        gallery.addText(`Evidencias · ${report.member} · ${report.title}`, { x: 0.55, y: 0.28, w: 12.2, h: 0.45, fontSize: 17, bold: true, color: COLORS.navy, breakLine: false, margin: 0.02 });
        images.slice(offset, offset + 4).forEach((item, index) => {
          const x = index % 2 === 0 ? 0.6 : 6.85, y = index < 2 ? 1.05 : 4.15;
          gallery.addImage({ data: item.image.data, ...fitImage(item.image, x, y, 5.75, 2.35), altText: item.evidence.file_name || 'Evidencia' });
          gallery.addText(item.evidence.file_name || 'Evidencia adjunta', { x, y: y + 2.4, w: 5.75, h: 0.25, fontSize: 9, color: COLORS.muted, margin: 0 });
        });
      }
    }
    await ppt.writeFile({ fileName: filename });
    return { skippedImages };
  }

  async function withImageCache(exportFn, options) {
    try { return await exportFn(options); }
    finally { imageCache.clear(); }
  }

  window.ReportExport = {
    excel: options => withImageCache(buildExcel, options),
    powerpoint: options => withImageCache(buildPowerpoint, options),
    safeFilenamePart
  };
})();
