const express = require('express');
const cors = require('cors');
require('dotenv').config();
const { BrevoClient } = require('@getbrevo/brevo');

const app = express();
const port = process.env.PORT || 5000;

// Middleware
app.use(cors());
app.use(express.json());

// Initialize Brevo API
const brevo = new BrevoClient({
  apiKey: process.env.BREVO_API_KEY,
});

// In-memory store for OTPs: Map<email, { code, expiresAt }>
const otpStore = new Map();

// Helper function to send email via Brevo
const sendEmail = async (toEmail, subject, htmlContent) => {
  if (!process.env.BREVO_API_KEY || !process.env.BREVO_SENDER_EMAIL) {
    throw new Error('Server missing email configuration (.env)');
  }

  return brevo.transactionalEmails.sendTransacEmail({
    subject: subject,
    sender: { name: "ProFlow", email: process.env.BREVO_SENDER_EMAIL },
    to: [{ email: toEmail }],
    htmlContent: htmlContent,
  });
};

// Send Invitation Endpoint
app.post('/api/send-invitation', async (req, res) => {
  const { projectId, projectName, inviterEmail, recipientEmails } = req.body;

  if (!recipientEmails || !Array.isArray(recipientEmails) || recipientEmails.length === 0) {
    return res.status(400).json({ error: 'recipientEmails must be a non-empty array.' });
  }

  try {
    const htmlBody = `
      <div style="font-family: Arial, sans-serif; padding: 20px; color: #333;">
        <h2 style="color: #4F46E5;">You've been added to a new project!</h2>
        <p>Hello,</p>
        <p><strong>${inviterEmail}</strong> has added you to their project team for <strong>${projectName}</strong> on ProFlow.</p>
        <p>Log in to your dashboard to view your new workspace and get started on your tasks.</p>
        <br/>
        <p>Best,<br/>The ProFlow Team</p>
      </div>
    `;

    const responses = [];
    for (const email of recipientEmails) {
      const data = await sendEmail(email, `Invitation: Join ${projectName} on ProFlow`, htmlBody);
      responses.push(data);
    }

    res.status(200).json({ success: true, message: 'Invitations sent!', data: responses });
  } catch (error) {
    console.error('Failed to send email:', error);
    res.status(500).json({ error: 'Failed to send invitation emails.', details: error.message });
  }
});

// Send OTP Endpoint
app.post('/api/auth/send-otp', async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'Email is required.' });

  // Generate 6-digit OTP
  const otpCode = Math.floor(100000 + Math.random() * 900000).toString();
  
  // Store OTP with 10-minute expiration
  otpStore.set(email, {
    code: otpCode,
    expiresAt: Date.now() + 10 * 60 * 1000,
  });

  try {
    const htmlBody = `
      <div style="font-family: Arial, sans-serif; padding: 20px; color: #333;">
        <h2 style="color: #4F46E5;">Verify your email</h2>
        <p>Your ProFlow verification code is:</p>
        <h1 style="letter-spacing: 5px; font-size: 32px; background: #f4f4f5; padding: 10px; display: inline-block; border-radius: 8px;">${otpCode}</h1>
        <p>This code will expire in 10 minutes.</p>
      </div>
    `;

    await sendEmail(email, 'ProFlow - Your Verification Code', htmlBody);
    res.status(200).json({ success: true, message: 'OTP sent to email.' });
  } catch (err) {
    console.error('Failed to send OTP:', err);
    res.status(500).json({ error: 'Failed to send OTP email.' });
  }
});

// Verify OTP Endpoint
app.post('/api/auth/verify-otp', (req, res) => {
  const { email, otp } = req.body;
  
  const storedData = otpStore.get(email);
  if (!storedData) {
    return res.status(400).json({ error: 'No OTP requested or OTP expired.' });
  }

  if (Date.now() > storedData.expiresAt) {
    otpStore.delete(email);
    return res.status(400).json({ error: 'OTP has expired.' });
  }

  if (storedData.code === otp) {
    otpStore.delete(email); // clear it after successful verification
    return res.status(200).json({ success: true, message: 'OTP verified successfully.' });
  } else {
    return res.status(400).json({ error: 'Invalid OTP code.' });
  }
});

// Send Welcome Email Endpoint
app.post('/api/auth/welcome', async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'Email is required.' });

  try {
    const htmlBody = `
      <div style="font-family: Arial, sans-serif; padding: 20px; color: #333;">
        <h2 style="color: #4F46E5;">Welcome to ProFlow!</h2>
        <p>Hi there,</p>
        <p>Your ProFlow account has been created successfully. We're excited to have you on board!</p>
        <p>You can now start creating projects, inviting your team members, and organizing your tasks with ease.</p>
        <br/>
        <p>Happy planning,<br/>The ProFlow Team</p>
      </div>
    `;

    await sendEmail(email, 'Welcome to ProFlow!', htmlBody);
    res.status(200).json({ success: true, message: 'Welcome email sent.' });
  } catch (err) {
    console.error('Failed to send welcome email:', err);
    res.status(500).json({ error: 'Failed to send welcome email.' });
  }
});

// Send Task Assignment Email Endpoint
app.post('/api/send-task-assignment', async (req, res) => {
  const { assignedToEmail, projectName, taskTitle, taskDescription, deadline } = req.body;
  
  if (!assignedToEmail || !projectName || !taskTitle) {
    return res.status(400).json({ error: 'Missing required assignment fields.' });
  }

  try {
    const deadlineString = deadline 
      ? `<strong>${new Date(deadline).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}</strong>`
      : '<em>No deadline specified</em>';

    const htmlBody = `
      <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e5e7eb; border-radius: 8px;">
        <h2 style="color: #4F46E5; margin-top: 0;">New Task Assigned</h2>
        <p>Hello,</p>
        <p>You have been assigned a new task in the <strong>${projectName}</strong> project on ProFlow.</p>
        
        <div style="background-color: #f3f4f6; padding: 15px; border-radius: 6px; margin: 20px 0;">
          <h3 style="margin-top: 0; color: #111827;">${taskTitle}</h3>
          <p style="color: #4b5563; white-space: pre-wrap; margin-bottom: 15px;">${taskDescription || '<em>No description provided</em>'}</p>
          <div style="border-top: 1px solid #d1d5db; padding-top: 12px; font-size: 14px;">
            <span style="color: #6b7280;">Deadline: </span> ${deadlineString}
          </div>
        </div>

        <p style="margin-top: 25px;">Log in to your dashboard to view the full board and get started.</p>
        <br/>
        <p style="color: #6b7280; font-size: 14px;">Best,<br/>The ProFlow Team</p>
      </div>
    `;

    await sendEmail(assignedToEmail, `New Task: ${taskTitle} (${projectName})`, htmlBody);
    res.status(200).json({ success: true, message: 'Assignment email sent.' });
  } catch (err) {
    console.error('Failed to send assignment email:', err);
    res.status(500).json({ error: 'Failed to send assignment email.' });
  }
});

// Basic health check
app.get('/health', (req, res) => {
  res.status(200).send('Server is healthy');
});

// Render completely blocks idle processes after 15 minutes.
// This self-ping checks its own health endpoint every 14 minutes, completely circumventing it!
const RENDER_EXTERNAL_URL = process.env.RENDER_EXTERNAL_URL;
if (RENDER_EXTERNAL_URL) {
  setInterval(async () => {
    try {
      await fetch(`${RENDER_EXTERNAL_URL}/health`);
      console.log('Automated self-ping successful: Server kept alive!');
    } catch (err) {
      console.error('Self-ping failed:', err);
    }
  }, 14 * 60 * 1000); // 14 minutes in milliseconds
}

app.listen(port, () => {
  console.log(`Backend server is running on http://localhost:${port}`);
});
