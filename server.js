const express = require('express');
const cors = require('cors');
require('dotenv').config();
const { BrevoClient } = require('@getbrevo/brevo');

const app = express();
const port = process.env.PORT || 5000;

const MORNING_REMINDER_HOUR = 9;
const NIGHT_REMINDER_HOUR = 21;

// Middleware
app.use(cors());
app.use(express.json());

// Initialize Brevo API
const brevo = new BrevoClient({
  apiKey: process.env.BREVO_API_KEY,
});

// In-memory store for OTPs: Map<email, { code, expiresAt }>
const otpStore = new Map();

// In-memory reminder state:
// Map<taskId, { assignedToEmail, projectName, taskTitle, adminEmail, status, active }>
const taskReminderStore = new Map();
// Prevent duplicate sends in a day slot: Set<`${dateKey}-${slot}-${taskId}`>
const reminderSendGuard = new Set();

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

const sendAssigneeReminderEmail = async ({ assignedToEmail, projectName, taskTitle }) => {
  const htmlBody = `
    <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e5e7eb; border-radius: 8px;">
      <h2 style="color: #4F46E5; margin-top: 0;">Task Reminder</h2>
      <p>Hello,</p>
      <p>This is a reminder to continue work on your assigned task in <strong>${projectName}</strong>.</p>
      <div style="background-color: #f9fafb; padding: 14px; border-radius: 8px; margin: 18px 0;">
        <p style="margin: 0;"><strong>Task:</strong> ${taskTitle}</p>
      </div>
      <p>Please move the task to <strong>In Review</strong> once your work is complete.</p>
      <p style="color: #6b7280; font-size: 14px;">Best,<br/>ProFlow</p>
    </div>
  `;
  await sendEmail(assignedToEmail, `Reminder: ${taskTitle} (${projectName})`, htmlBody);
};

const sendAdminReviewEmail = async ({ adminEmail, projectName, taskTitle, assignedToEmail }) => {
  const htmlBody = `
    <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e5e7eb; border-radius: 8px;">
      <h2 style="color: #4F46E5; margin-top: 0;">Task Ready For Review</h2>
      <p>Hello Admin,</p>
      <p>A task has reached the <strong>In Review</strong> stage in <strong>${projectName}</strong>.</p>
      <div style="background-color: #f9fafb; padding: 14px; border-radius: 8px; margin: 18px 0;">
        <p style="margin: 0 0 6px 0;"><strong>Task:</strong> ${taskTitle}</p>
        <p style="margin: 0;"><strong>Assignee:</strong> ${assignedToEmail}</p>
      </div>
      <p>Please review and take action.</p>
      <p style="color: #6b7280; font-size: 14px;">Best,<br/>ProFlow</p>
    </div>
  `;
  await sendEmail(adminEmail, `Review Needed: ${taskTitle} (${projectName})`, htmlBody);
};

const sendReviewDecisionEmail = async ({
  assignedToEmail,
  projectName,
  taskTitle,
  decision,
  feedback
}) => {
  const approved = decision === 'approved';
  const title = approved ? 'Task Approved' : 'Task Needs Rework';
  const statusText = approved ? 'approved and moved to Done' : 'sent back to To Do for rework';
  const feedbackHtml = feedback
    ? `<div style="background-color: #f3f4f6; padding: 12px; border-radius: 6px; margin-top: 12px;"><strong>Admin feedback:</strong><br/>${feedback}</div>`
    : '';

  const htmlBody = `
    <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e5e7eb; border-radius: 8px;">
      <h2 style="color: ${approved ? '#059669' : '#D97706'}; margin-top: 0;">${title}</h2>
      <p>Hello,</p>
      <p>Your task in <strong>${projectName}</strong> has been reviewed by the project admin.</p>
      <div style="background-color: #f9fafb; padding: 14px; border-radius: 8px; margin: 18px 0;">
        <p style="margin: 0 0 8px 0;"><strong>Task:</strong> ${taskTitle}</p>
        <p style="margin: 0;"><strong>Decision:</strong> ${statusText}</p>
      </div>
      ${feedbackHtml}
      <p style="color: #6b7280; font-size: 14px; margin-top: 16px;">Best,<br/>ProFlow</p>
    </div>
  `;

  await sendEmail(assignedToEmail, `Review Update: ${taskTitle} (${projectName})`, htmlBody);
};

const getCurrentReminderSlot = (date = new Date()) => {
  const hour = date.getHours();
  if (hour === MORNING_REMINDER_HOUR) return 'morning';
  if (hour === NIGHT_REMINDER_HOUR) return 'night';
  return null;
};

const getDateKey = (date = new Date()) => date.toISOString().slice(0, 10);

const processScheduledReminders = async () => {
  const now = new Date();
  const slot = getCurrentReminderSlot(now);
  if (!slot) return;

  const dateKey = getDateKey(now);
  for (const [taskId, reminder] of taskReminderStore.entries()) {
    if (!reminder.active || reminder.status === 'review') continue;

    const guardKey = `${dateKey}-${slot}-${taskId}`;
    if (reminderSendGuard.has(guardKey)) continue;

    try {
      await sendAssigneeReminderEmail(reminder);
      reminderSendGuard.add(guardKey);
      console.log(`Reminder email sent for task ${taskId} (${slot}).`);
    } catch (err) {
      console.error(`Failed reminder send for task ${taskId}:`, err.message);
    }
  }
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
  const { assignedToEmail, projectName, taskTitle, taskDescription, deadline, priority, labels } = req.body;
  
  if (!assignedToEmail || !projectName || !taskTitle) {
    return res.status(400).json({ error: 'Missing required assignment fields.' });
  }

  try {
    const deadlineString = deadline 
      ? `<strong>${new Date(deadline).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}</strong>`
      : '<em>No deadline specified</em>';

    const labelsHtml = Array.isArray(labels) && labels.length > 0
      ? `<div style="margin-top: 10px;"><span style="color: #6b7280;">Labels:</span> ${labels.map((l) => `<span style="display:inline-block;margin-right:6px;background:#eef2ff;color:#3730a3;padding:2px 8px;border-radius:999px;font-size:12px;">#${l}</span>`).join('')}</div>`
      : '';
    const priorityHtml = priority
      ? `<div style="margin-top: 10px;"><span style="color: #6b7280;">Priority:</span> <strong>${String(priority).toUpperCase()}</strong></div>`
      : '';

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
          ${priorityHtml}
          ${labelsHtml}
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

// Send Task Updated Email Endpoint
app.post('/api/send-task-updated', async (req, res) => {
  const { assignedToEmail, projectName, taskTitle, taskDescription, deadline, priority, labels } = req.body;

  if (!assignedToEmail || !projectName || !taskTitle) {
    return res.status(400).json({ error: 'Missing required task update fields.' });
  }

  try {
    const deadlineString = deadline
      ? `<strong>${new Date(deadline).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}</strong>`
      : '<em>No deadline specified</em>';

    const labelsHtml = Array.isArray(labels) && labels.length > 0
      ? `<div style="margin-top: 10px;"><span style="color: #6b7280;">Labels:</span> ${labels.map((l) => `<span style="display:inline-block;margin-right:6px;background:#eef2ff;color:#3730a3;padding:2px 8px;border-radius:999px;font-size:12px;">#${l}</span>`).join('')}</div>`
      : '';
    const priorityHtml = priority
      ? `<div style="margin-top: 10px;"><span style="color: #6b7280;">Priority:</span> <strong>${String(priority).toUpperCase()}</strong></div>`
      : '';

    const htmlBody = `
      <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e5e7eb; border-radius: 8px;">
        <h2 style="color: #4F46E5; margin-top: 0;">Task Updated</h2>
        <p>Hello,</p>
        <p>A task assigned to you in <strong>${projectName}</strong> has been updated.</p>
        <div style="background-color: #f3f4f6; padding: 15px; border-radius: 6px; margin: 20px 0;">
          <h3 style="margin-top: 0; color: #111827;">${taskTitle}</h3>
          <p style="color: #4b5563; white-space: pre-wrap; margin-bottom: 15px;">${taskDescription || '<em>No description provided</em>'}</p>
          <div style="border-top: 1px solid #d1d5db; padding-top: 12px; font-size: 14px;">
            <span style="color: #6b7280;">Deadline: </span> ${deadlineString}
          </div>
          ${priorityHtml}
          ${labelsHtml}
        </div>
        <p>Please check your board for the latest details.</p>
        <p style="color: #6b7280; font-size: 14px;">Best,<br/>ProFlow</p>
      </div>
    `;

    await sendEmail(assignedToEmail, `Task Updated: ${taskTitle} (${projectName})`, htmlBody);
    res.status(200).json({ success: true, message: 'Task update email sent.' });
  } catch (err) {
    console.error('Failed to send task update email:', err);
    res.status(500).json({ error: 'Failed to send task update email.' });
  }
});

// Send Task Deleted Email Endpoint
app.post('/api/send-task-deleted', async (req, res) => {
  const { assignedToEmail, projectName, taskTitle } = req.body;

  if (!assignedToEmail || !projectName || !taskTitle) {
    return res.status(400).json({ error: 'Missing required task delete fields.' });
  }

  try {
    const htmlBody = `
      <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e5e7eb; border-radius: 8px;">
        <h2 style="color: #DC2626; margin-top: 0;">Task Deleted</h2>
        <p>Hello,</p>
        <p>The following task assigned to you in <strong>${projectName}</strong> was deleted:</p>
        <div style="background-color: #fef2f2; padding: 15px; border-radius: 6px; margin: 20px 0; border: 1px solid #fecaca;">
          <p style="margin: 0;"><strong>${taskTitle}</strong></p>
        </div>
        <p>If this was unexpected, please contact your project admin.</p>
        <p style="color: #6b7280; font-size: 14px;">Best,<br/>ProFlow</p>
      </div>
    `;

    await sendEmail(assignedToEmail, `Task Deleted: ${taskTitle} (${projectName})`, htmlBody);
    res.status(200).json({ success: true, message: 'Task deletion email sent.' });
  } catch (err) {
    console.error('Failed to send task deletion email:', err);
    res.status(500).json({ error: 'Failed to send task deletion email.' });
  }
});

// Notify assignee when admin approves/rejects a review
app.post('/api/send-review-decision', async (req, res) => {
  const { assignedToEmail, projectName, taskTitle, decision, feedback } = req.body;

  if (!assignedToEmail || !projectName || !taskTitle || !decision) {
    return res.status(400).json({ error: 'Missing required review decision fields.' });
  }

  const normalizedDecision = String(decision).toLowerCase();
  if (normalizedDecision !== 'approved' && normalizedDecision !== 'rejected') {
    return res.status(400).json({ error: 'decision must be either approved or rejected.' });
  }

  try {
    await sendReviewDecisionEmail({
      assignedToEmail,
      projectName,
      taskTitle,
      decision: normalizedDecision,
      feedback
    });
    return res.status(200).json({ success: true, message: 'Review decision email sent.' });
  } catch (err) {
    console.error('Failed to send review decision email:', err);
    return res.status(500).json({ error: 'Failed to send review decision email.' });
  }
});

// Register task for twice-daily reminders until it reaches "review"
app.post('/api/task-reminders/register', (req, res) => {
  const { taskId, assignedToEmail, assignedToUid, projectName, taskTitle, adminEmail, status } = req.body;

  if (!taskId || !assignedToEmail || !assignedToUid || !projectName || !taskTitle || !adminEmail) {
    return res.status(400).json({ error: 'Missing required reminder registration fields.' });
  }

  const normalizedStatus = (status || 'todo').toLowerCase();
  const isRemindable = normalizedStatus !== 'review' && normalizedStatus !== 'done';
  taskReminderStore.set(taskId, {
    assignedToEmail,
    assignedToUid,
    projectName,
    taskTitle,
    adminEmail,
    status: normalizedStatus,
    active: isRemindable
  });

  return res.status(200).json({ success: true, message: 'Task reminder registered.' });
});

// Update task reminder status; notify admin when task reaches "review"
app.post('/api/task-reminders/status', async (req, res) => {
  const { taskId, status, movedByUid } = req.body;
  if (!taskId || !status) {
    return res.status(400).json({ error: 'taskId and status are required.' });
  }

  const reminder = taskReminderStore.get(taskId);
  if (!reminder) {
    return res.status(404).json({ error: 'Task reminder not found.' });
  }

  const previousStatus = reminder.status;
  const nextStatus = String(status).toLowerCase();
  reminder.status = nextStatus;
  reminder.active = nextStatus !== 'review' && nextStatus !== 'done';

  const movedToReviewByAssignee = nextStatus === 'review' && movedByUid && movedByUid === reminder.assignedToUid;
  if (movedToReviewByAssignee && previousStatus !== 'review') {
    try {
      await sendAdminReviewEmail(reminder);
    } catch (err) {
      console.error(`Failed to send admin review email for task ${taskId}:`, err.message);
      return res.status(500).json({ error: 'Status updated but failed to send admin review email.' });
    }
  }

  return res.status(200).json({ success: true, message: 'Task reminder status updated.' });
});

// Remove reminder tracking when task is deleted
app.post('/api/task-reminders/remove', (req, res) => {
  const { taskId } = req.body;
  if (!taskId) {
    return res.status(400).json({ error: 'taskId is required.' });
  }
  taskReminderStore.delete(taskId);
  return res.status(200).json({ success: true, message: 'Task reminder removed.' });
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

// Check once per minute; send reminders only at exact morning/night hours.
setInterval(() => {
  processScheduledReminders().catch((err) => {
    console.error('Scheduled reminder processing failed:', err.message);
  });
}, 60 * 1000);

app.listen(port, () => {
  console.log(`Backend server is running on http://localhost:${port}`);
});
