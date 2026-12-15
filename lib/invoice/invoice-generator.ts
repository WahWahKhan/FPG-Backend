// lib/invoice/invoice-generator.ts
//
// Tax invoice attached to website (PayPal) orders, built in capture-order.js.
// Layout lives in ./branded-pdf (landscape A4, website colours, diagonal
// watermark) - an identical copy of the frontend Invoice Builder's renderer.

import jsPDF from 'jspdf';
import { SupplierInvoiceData } from './invoice-types';
import { COMPANY_INFO } from './invoice-config';
import { renderBrandedDocument, formatDocDate, money, pickupParty, freightRow } from './branded-pdf';

const join = (...parts: (string | undefined | null)[]) =>
  parts.map(p => (p || '').trim()).filter(Boolean).join(' ');

export const generateInvoicePDF = (invoiceData: SupplierInvoiceData, captureId?: string): jsPDF => {
  const c = invoiceData.customer;
  const ship = invoiceData.shippingAddress || {
    company: c.company,
    address: c.address,
    suburb: c.suburb,
    state: c.state,
    postcode: c.postcode,
    phone: c.phone,
  };

  const totalsRows = [{ label: 'Subtotal', value: money(invoiceData.subtotal) }];
  if (invoiceData.discount > 0) {
    totalsRows.push({
      label: `Discount (${Math.round(invoiceData.discount)}%)`,
      value: `-${money(invoiceData.discountAmount)}`,
    });
  }
  totalsRows.push(freightRow(invoiceData.shippingCharge, invoiceData.fulfilment));
  totalsRows.push({ label: 'GST 10%', value: money(invoiceData.gst) });

  const infoLines: { text: string; bold?: boolean }[] = [
    { text: 'Paid in full via PayPal', bold: true },
    { text: `Payment date: ${formatDocDate(invoiceData.invoiceDate)}` },
  ];
  if (captureId) infoLines.push({ text: `PayPal Capture ID: ${captureId}` });
  infoLines.push({ text: 'No further payment is required.' });

  const terms = [
    `Thank you for your order. Keep this tax invoice for your records.`,
    `Questions about this order? Contact ${COMPANY_INFO.email} or ${COMPANY_INFO.phone} quoting ${invoiceData.invoiceNumber}.`,
    invoiceData.notes && invoiceData.notes.trim() ? `\nNotes: ${invoiceData.notes.trim()}` : '',
  ].filter(Boolean).join(' ');

  return renderBrandedDocument({
    title: 'Tax Invoice',
    docNumber: invoiceData.invoiceNumber,
    meta: [
      { label: 'Invoice No.', value: invoiceData.invoiceNumber },
      { label: 'Date', value: formatDocDate(invoiceData.invoiceDate) },
      { label: 'PO No.', value: invoiceData.poNumber || 'N/A' },
      { label: 'Status', value: 'PAID', highlight: true },
    ],
    billTo: {
      heading: 'Bill To',
      name: c.company || c.name,
      lines: [
        c.company && c.name ? `Attn: ${c.name}` : '',
        c.address,
        join(c.suburb, c.state, c.postcode),
        'Australia',
      ],
    },
    shipTo: invoiceData.fulfilment === 'pickup'
      ? pickupParty()
      : {
          heading: 'Deliver To',
          name: ship.company || c.name,
          lines: [ship.address, join(ship.suburb, ship.state, ship.postcode), 'Australia'],
        },
    details: {
      heading: 'Contact & Payment',
      rows: [
        { label: 'Contact', value: c.name },
        { label: 'Email', value: c.email },
        { label: 'Phone', value: ship.phone || c.phone },
        { label: 'Payment', value: 'PayPal (paid)' },
      ],
    },
    items: invoiceData.items,
    infoPanel: { heading: 'Payment Status', lines: infoLines },
    termsPanel: { heading: 'Terms & Notes', text: terms },
    totals: { rows: totalsRows, grandLabel: 'Total Paid (AUD)', grandValue: money(invoiceData.total) },
  });
};

export const calculateDueDate = (invoiceDate: string, paymentTerms: string): string => {
  const date = new Date(invoiceDate);
  
  switch (paymentTerms) {
    case 'EOM 30':
      const endOfMonth = new Date(date.getFullYear(), date.getMonth() + 1, 0);
      endOfMonth.setDate(endOfMonth.getDate() + 30);
      return endOfMonth.toISOString().split('T')[0];
    case 'Net 15':
      date.setDate(date.getDate() + 15);
      return date.toISOString().split('T')[0];
    case 'Net 30':
      date.setDate(date.getDate() + 30);
      return date.toISOString().split('T')[0];
    case 'Net 60':
      date.setDate(date.getDate() + 60);
      return date.toISOString().split('T')[0];
    case 'COD':
      return invoiceDate;
    default:
      return invoiceDate;
  }
};