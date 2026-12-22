const { chromium } = require('playwright');
const ejs = require('ejs');
const path = require('path');
const fs = require('fs').promises;
const logger = require('./logger');

/**
 * Generate PDF from EJS template supporting A4, A5, 80mm thermal, and 58mm thermal formats
 */
const generatePDF = async (templateName, data, outputPath = null, options = {}) => {
  let browser;
  try {
    const templatePath = path.join(__dirname, '..', 'templates', `${templateName}.ejs`);
    const templateFormat = String(
      options.templateFormat || data?.templateFormat || data?.snapshot?.invoiceTemplateId || 'a4'
    ).toLowerCase();

    const html = await ejs.renderFile(templatePath, { ...data, templateFormat });

    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext();
    const page = await context.newPage();

    await page.setContent(html, { waitUntil: 'networkidle' });

    let pdfConfig = {
      format: 'A4',
      printBackground: true,
      margin: { top: '0px', right: '0px', bottom: '0px', left: '0px' }
    };

    if (templateFormat === 'a5') {
      pdfConfig = {
        format: 'A5',
        printBackground: true,
        margin: { top: '4px', right: '4px', bottom: '4px', left: '4px' }
      };
    } else if (templateFormat === 'thermal_80mm' || templateFormat === '80mm') {
      pdfConfig = {
        width: '80mm',
        printBackground: true,
        margin: { top: '4px', right: '4px', bottom: '4px', left: '4px' }
      };
    } else if (templateFormat === 'thermal_58mm' || templateFormat === '58mm') {
      pdfConfig = {
        width: '58mm',
        printBackground: true,
        margin: { top: '2px', right: '2px', bottom: '2px', left: '2px' }
      };
    }

    const pdfBuffer = await page.pdf(pdfConfig);

    if (outputPath) {
      const dir = path.dirname(outputPath);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(outputPath, pdfBuffer);
    }

    return pdfBuffer;
  } catch (error) {
    logger.error(`PDF Generation Error (${templateName}):`, error);
    throw error;
  } finally {
    if (browser) {
      await browser.close();
    }
  }
};

const amountToWords = (amount) => {
  const a = [
    '', 'One ', 'Two ', 'Three ', 'Four ', 'Five ', 'Six ', 'Seven ', 'Eight ', 'Nine ',
    'Ten ', 'Eleven ', 'Twelve ', 'Thirteen ', 'Fourteen ', 'Fifteen ', 'Sixteen ', 'Seventeen ', 'Eighteen ', 'Nineteen '
  ];
  const b = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

  const inWords = (num) => {
    if ((num = num.toString()).length > 9) return 'overflow';
    const n = ('000000000' + num).substr(-9).match(/^(\d{2})(\d{2})(\d{2})(\d{1})(\d{2})$/);
    if (!n) return '';
    let str = '';
    str += Number(n[1]) !== 0 ? (a[Number(n[1])] || b[n[1][0]] + ' ' + a[n[1][1]]) + 'Crore ' : '';
    str += Number(n[2]) !== 0 ? (a[Number(n[2])] || b[n[2][0]] + ' ' + a[n[2][1]]) + 'Lakh ' : '';
    str += Number(n[3]) !== 0 ? (a[Number(n[3])] || b[n[3][0]] + ' ' + a[n[3][1]]) + 'Thousand ' : '';
    str += Number(n[4]) !== 0 ? (a[Number(n[4])] || b[n[4][0]] + ' ' + a[n[4][1]]) + 'Hundred ' : '';
    str += Number(n[5]) !== 0 ? (str !== '' ? 'and ' : '') + (a[Number(n[5])] || b[n[5][0]] + ' ' + a[n[5][1]]) : '';
    return str;
  };

  const n = Math.floor(amount);
  const paise = Math.round((amount - n) * 100);
  let res = inWords(n) + 'Rupees ';
  if (paise > 0) res += 'and ' + inWords(paise) + 'Paise ';
  return res + 'Only';
};

module.exports = {
  generatePDF,
  amountToWords
};
