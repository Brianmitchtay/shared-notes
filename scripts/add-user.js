// Create a user or reset their password:
//   npm run add-user -- brian
// Prompts for the password (hidden). Run once for each of you.
import bcrypt from 'bcryptjs';
import readline from 'node:readline';
import { db } from '../db.js';

const username = (process.argv[2] || '').trim();
if (!username) {
  console.error('Usage: npm run add-user -- <username>');
  process.exit(1);
}

function askHidden(prompt) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => {
      if (s.includes(prompt)) rl.output.write(prompt);
    };
    rl.question(prompt, (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    });
  });
}

const pw = process.env.NEW_PASSWORD ?? (await askHidden(`Password for ${username}: `));
if (pw.length < 10) {
  console.error('Use at least 10 characters.');
  process.exit(1);
}
if (!process.env.NEW_PASSWORD) {
  const again = await askHidden('Again: ');
  if (again !== pw) {
    console.error("Passwords don't match.");
    process.exit(1);
  }
}

const hash = bcrypt.hashSync(pw, 12);
const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
if (existing) {
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, existing.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(existing.id); // sign out everywhere
  console.log(`Password updated for ${username} (all their sessions signed out).`);
} else {
  db.prepare('INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)').run(username, hash, Date.now());
  console.log(`Created user ${username}.`);
}
