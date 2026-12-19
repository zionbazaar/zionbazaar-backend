const nodemailer = require('nodemailer');

const sendEmail = async (options) => {
  const smtpUser = (process.env.SMTP_MAIL || '').trim();
  const smtpPass = process.env.SMTP_PASSWORD || '';

  if (!smtpUser || !smtpPass) {
    throw new Error('SMTP credentials are not configured');
  }

  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: process.env.SMTP_PORT,
    service: process.env.SMTP_SERVICE,
    auth: {
      user: smtpUser,
      pass: smtpPass,
    },
  });

  const fromName = (process.env.SMTP_FROM_NAME || 'ZionBazaar').trim();
  const mailOptions = {
    from: `${fromName} <${smtpUser}>`,
    to: options.email,
    subject: options.subject,
    html: options.message,
  };

  if (options.text) {
    mailOptions.text = options.text;
  }

  await transporter.sendMail(mailOptions);
};

module.exports = sendEmail;
