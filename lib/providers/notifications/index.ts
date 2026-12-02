import type { ChannelProvider } from "./types";
import { MockChannelProvider } from "./mock";
import { ResendEmailProvider } from "./email";

export function getEmailProvider(): ChannelProvider {
  return process.env.EMAIL_PROVIDER === "resend" ? new ResendEmailProvider() : new MockChannelProvider("email");
}

export * from "./types";
