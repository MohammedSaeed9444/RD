import { Injectable } from '@nestjs/common';

export interface Mail {
  to: string;
  subject: string;
  text: string;
}

/**
 * The email provider is not chosen yet (see the build plan's decisions).
 * Until then, mail is printed to the console and kept in memory for tests.
 */
@Injectable()
export class MailerService {
  readonly sent: Mail[] = [];

  async send(mail: Mail) {
    this.sent.push(mail);
    if (this.sent.length > 200) this.sent.shift();
    if (process.env.NODE_ENV !== 'test') {
      console.log(`[mail] to=${mail.to} subject="${mail.subject}"\n${mail.text}\n`);
    }
  }
}
