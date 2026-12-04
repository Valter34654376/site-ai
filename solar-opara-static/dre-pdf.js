import { dreBasis, dreContextNote, statementRows } from "./dre.js?v=complete2";

const issueDate = new Intl.DateTimeFormat("pt-BR", {
  timeZone: "America/Sao_Paulo", dateStyle: "short", timeStyle: "short",
});

export function buildDrePdf(JsPDF, report, { money, dateBR }, documentNumber, issuedAt = new Date()) {
  const doc = new JsPDF({ unit: "mm", format: "a4", orientation: "portrait", compress: true });
  const { period, receipts, expenses, revenue, costs, result, margin } = report;
  const left = 14;
  const right = 196;
  const width = right - left;
  const top = 46;
  const bottom = 278;
  const forest = [28, 55, 44];
  const gold = [205, 163, 87];
  const ink = [35, 40, 37];
  const muted = [83, 92, 86];
  const border = [220, 227, 223];
  const tint = [240, 245, 241];
  const negative = [166, 59, 54];
  const range = `${dateBR(period.start)} a ${dateBR(period.end)}`;
  const currency = cents => money(cents / 100).replace(/\u00a0/g, " ");
  const created = issueDate.format(issuedAt);
  const fonts = (size, style, color) => doc.setFont("helvetica", style).setFontSize(size).setTextColor(...color);
  let y = top;

  doc.setProperties({ title: `Solar Opará | DRE mensal | ${period.label}`, author: "Solar Opará", subject: `Resultado financeiro de ${range}` });
  doc.setLanguage("pt-BR");

  function header() {
    doc.setFillColor(...forest).rect(0, 0, 210, 38, "F");
    doc.setFillColor(...gold).rect(0, 38, 210, 1, "F");
    fonts(11, "bold", [255, 255, 255]);
    doc.text("SOLAR OPARÁ", left, 12);
    fonts(8.5, "normal", [231, 240, 235]);
    doc.text(`CNPJ ${documentNumber}`, right, 12, { align: "right" });
    fonts(20, "bold", [255, 255, 255]);
    doc.text("Demonstração do Resultado", left, 23);
    fonts(9.5, "normal", [231, 240, 235]);
    doc.text(`DRE mensal  |  ${period.label}`, left, 31);
    doc.text(range, right, 31, { align: "right" });
    y = top;
  }

  function newPage() {
    doc.addPage();
    header();
  }

  function table(title, columns, rows) {
    const lineHeight = 3.9;
    const pad = 2.1;
    const rowHeight = lines => lines * lineHeight + 2 * pad;
    const titleHeight = 8;
    const headerHeight = 8;
    const linesThatFit = () => Math.floor((bottom - y - 2 * pad) / lineHeight);
    const fullPageLines = Math.floor((bottom - top - titleHeight - headerHeight - 2 * pad) / lineHeight);
    const drawHeading = continued => {
      if (y + titleHeight + headerHeight + rowHeight(1) > bottom) newPage();
      fonts(11.5, "bold", forest);
      doc.text(continued ? `${title} (continuação)` : title, left, y + 4.4);
      y += titleHeight;
      if (!rows.length) return;
      doc.setFillColor(...tint).rect(left, y, width, headerHeight, "F");
      fonts(8.3, "bold", muted);
      let x = left;
      for (const column of columns) {
        const offset = column.right ? column.width - pad : pad;
        doc.text(column.label, x + offset, y + 5.2, { align: column.right ? "right" : "left" });
        x += column.width;
      }
      y += headerHeight;
    };

    drawHeading(false);
    if (!rows.length) {
      fonts(9, "normal", muted);
      doc.text("Sem lançamentos no mês.", left, y + 3.8);
      y += 12;
      return;
    }

    rows.forEach((row, index) => {
      fonts(8.5, "normal", ink);
      const cells = row.map((text, i) => doc.splitTextToSize(String(text).normalize("NFC"), columns[i].width - 2 * pad));
      const maxLines = Math.max(1, ...cells.map(lines => lines.length));
      if (linesThatFit() < 1 || (index > 0 && maxLines <= fullPageLines && maxLines > linesThatFit())) {
        newPage();
        drawHeading(true);
      }

      let offset = 0;
      while (offset < maxLines) {
        const lines = Math.min(maxLines - offset, linesThatFit());
        const height = rowHeight(lines);
        if (index % 2 === 0) doc.setFillColor(249, 251, 250).rect(left, y, width, height, "F");
        fonts(8.5, "normal", ink);
        let x = left;
        cells.forEach((cell, i) => {
          const column = columns[i];
          const textX = x + (column.right ? column.width - pad : pad);
          cell.slice(offset, offset + lines).forEach((line, j) => {
            doc.text(line, textX, y + pad + 3 + j * lineHeight, { align: column.right ? "right" : "left" });
          });
          x += column.width;
        });
        y += height;
        doc.setDrawColor(...border).line(left, y, right, y);
        offset += lines;
        if (offset < maxLines) {
          newPage();
          drawHeading(true);
        }
      }
    });
    y += 6;
  }

  header();
  const cards = [
    ["Receitas confirmadas", currency(revenue), `${report.realizedReceiptCount ?? receipts.length} recebimento(s) realizado(s)`, forest],
    ["Despesas registradas", currency(costs), `${report.realizedExpenseCount ?? expenses.length} lançamento(s) realizado(s)`, ink],
    ["Resultado do mês", currency(result), `Margem ${margin}`, result < 0 ? negative : forest],
  ];
  const gap = 4;
  const cardWidth = (width - 2 * gap) / 3;
  cards.forEach(([label, value, detail, color], index) => {
    const x = left + index * (cardWidth + gap);
    doc.setFillColor(...tint).setDrawColor(...border).roundedRect(x, y, cardWidth, 26, 2, 2, "FD");
    fonts(8.5, "bold", muted);
    doc.text(label, x + 4, y + 6.5);
    fonts(14.5, "bold", color);
    const valueWidth = doc.getTextWidth(value);
    if (valueWidth > cardWidth - 8) doc.setFontSize(14.5 * (cardWidth - 8) / valueWidth);
    doc.text(value, x + 4, y + 15.5);
    fonts(8, "normal", muted);
    doc.text(detail, x + 4, y + 22);
  });
  y += 32;
  fonts(8.5, "normal", muted);
  const basis = doc.splitTextToSize(dreBasis + " Data-base: " + dateBR(report.cutoff || period.end) + ". " + dreContextNote + (report.indicators ? "" : " Indicadores complementares indisponíveis; traços não representam zero."), width);
  doc.text(basis, left, y);
  y += basis.length * 4 + 4;

  const ledgerColumns = label => [{ label: "Data", width: 24 }, { label: "Lançamento", width: 87 }, { label, width: 38 }, { label: "Valor", width: 33, right: true }];
  const ledgerRows = (rows, field) => rows.map(row => [dateBR(row.date), [row.title, ...row.details].join("\n"), row[field], currency(row.cents)]);
  table("Demonstrativo financeiro do mês", [{ label: "Descrição", width: 128 }, { label: "Valor / margem", width: 54, right: true }],
    statementRows([report]).map(row => [row.kind === "detail" ? "    " + row.label : row.label,
      typeof row.values[0] === "number" ? currency(row.values[0]) : row.values[0]]));
  table("Recebimentos cadastrados no mês (inclusive futuros)", ledgerColumns("Forma"), ledgerRows(receipts, "method"));
  table("Despesas cadastradas no mês (inclusive futuras)", ledgerColumns("Categoria"), ledgerRows(expenses, "categoryLabel"));

  const pages = doc.getNumberOfPages();
  for (let page = 1; page <= pages; page++) {
    doc.setPage(page);
    doc.setDrawColor(...border).line(left, 283, right, 283);
    fonts(8, "normal", muted);
    doc.text(`Solar Opará  ·  Emitido em ${created}`, left, 289);
    doc.text(`Página ${page} de ${pages}`, right, 289, { align: "right" });
  }
  return doc;
}
