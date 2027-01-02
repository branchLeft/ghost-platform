/** The words the log-in service's pages and emails carry for this instance.
 *
 * The keys are the service's own field names. The words are copied exactly from
 * the approved wording. Words in double braces are filled in by the service when
 * it sends a mail; they are kept as they are. A field that the service's
 * settings cannot hold is not listed here: the service's own text stays for it.
 */
import type { InviteText, LoginTexts, MailType } from './client.js';

export const LOGIN_TEXTS: LoginTexts = {
  loginText: {
    title: 'Log in.',
    description: 'Use the email address you signed up with.',
    loginNameLabel: 'Email address',
    loginNamePlaceholder: 'you@example.com',
    nextButtonText: 'Continue to password',
    registerButtonText: 'Make a log-in',
  },
  passwordText: {
    title: 'Your password.',
    description: 'Enter the password for this email address.',
    passwordLabel: 'Password',
    resetLinkText: 'I forgot my password',
    nextButtonText: 'Log in',
    minLength: 'At least',
    hasUppercase: 'An uppercase letter',
    hasLowercase: 'A lowercase letter',
    hasNumber: 'A number',
    hasSymbol: 'A symbol',
    confirmation: 'Both passwords match',
  },
  initializeUserText: {
    title: 'Choose your password.',
    description: 'The code comes from the email we sent you. Choose a password and you can log in.',
    codeLabel: 'Code from your email',
    newPasswordLabel: 'New password',
    newPasswordConfirmLabel: 'The same password again',
    nextButtonText: 'Set my password',
    resendButtonText: 'Send the code again',
  },
  initializeDoneText: {
    title: 'Your password is set.',
    description: 'Your email address is confirmed too. You can log in now.',
    nextButtonText: 'Log in',
    cancelButtonText: 'Cancel',
  },
  passwordResetDoneText: {
    title: 'Check your email.',
    description: 'We have sent you a link to set a new password.',
    nextButtonText: 'Continue',
  },
  initPasswordText: {
    title: 'Set a new password.',
    description: 'Enter the code from our email, then choose a new password.',
    codeLabel: 'Code from your email',
    newPasswordLabel: 'New password',
    newPasswordConfirmLabel: 'The same password again',
    nextButtonText: 'Set my password',
    resendButtonText: 'Send the code again',
  },
  initPasswordDoneText: {
    title: 'Your new password is set.',
    description: 'Use it the next time you log in.',
    nextButtonText: 'Continue',
    cancelButtonText: 'Cancel',
  },
  passwordChangeText: {
    title: 'Change your password.',
    description: 'Enter your current password, then the new one.',
    expiredDescription: 'Your password has expired. Enter it once more, then choose a new one.',
    oldPasswordLabel: 'Current password',
    newPasswordLabel: 'New password',
    newPasswordConfirmLabel: 'The same password again',
    cancelButtonText: 'Cancel',
    nextButtonText: 'Change my password',
  },
  passwordChangeDoneText: {
    title: 'Your password is changed.',
    description: 'Use the new one from now on.',
    nextButtonText: 'Continue',
  },
  registrationUserText: {
    title: 'Make your log-in.',
    description:
      'You log in with your email address. We send a link to it, and you choose a password from there.',
    emailLabel: 'Email address',
    firstnameLabel: 'First name',
    lastnameLabel: 'Last name',
    tosAndPrivacyLabel: 'Our terms',
    tosConfirm: 'I accept the',
    tosLinkText: 'terms of service',
    privacyConfirm: 'I accept the',
    privacyLinkText: 'privacy policy',
    backButtonText: 'I have a log-in',
    nextButtonText: 'Make my log-in',
  },
  emailVerificationText: {
    title: 'Check your email.',
    description: 'We have sent a code to your address. Enter it here.',
    codeLabel: 'Code from your email',
    nextButtonText: 'Confirm my address',
    resendButtonText: 'Send the code again',
  },
  emailVerificationDoneText: {
    title: 'Your address is confirmed.',
    description: 'You can continue from here.',
    nextButtonText: 'Continue',
    cancelButtonText: 'Cancel',
    loginButtonText: 'Log in',
  },
  initMfaPromptText: {
    title: 'Add a second step.',
    description:
      'With a second step, a stolen password is not enough to log in. You can skip this for now.',
    otpOption: 'An authenticator app',
    u2fOption: 'This device: fingerprint, face or PIN',
    nextButtonText: 'Set it up',
    skipButtonText: 'Skip for now',
  },
  logoutText: {
    title: 'You are logged out.',
    description: 'Log in again whenever you need to.',
    loginButtonText: 'Log in',
  },
  successLoginText: {
    title: 'You are logged in.',
    autoRedirectDescription:
      'We are taking you back to PublicPress. If nothing happens, press the button.',
    redirectedDescription: 'You can close this window now.',
    nextButtonText: 'Take me back',
  },
  footerText: {
    tos: 'Terms of service',
    privacyPolicy: 'Privacy policy',
    help: 'Help',
    supportEmail: 'Email support',
  },
};

/** The mail texts, english. A field left out keeps the text the service already has. */
export const MAIL_TEXTS: Readonly<Record<MailType, Partial<InviteText>>> = {
  invite_user: {
    subject: 'Choose your password for PublicPress',
    preHeader: 'One step, then you can log in.',
    title: 'Your PublicPress log-in.',
    greeting: 'Hello,',
    text: 'Someone used this email address to make a PublicPress log-in. If that was you, press the button to choose a password. You log in with this email address. If it was not you, you can ignore this email.',
    buttonText: 'Choose my password',
    footerText:
      'PublicPress, a platform, ecosystem & community for independent journalism. Operated by BRANCHLEFT LTD.',
  },
  passwordreset: {
    subject: 'Set a new PublicPress password',
    preHeader: 'A link to set a new password.',
    title: 'Set a new password.',
    greeting: 'Hello,',
    text: 'Someone asked to reset the password for {{.PreferredLoginName}}. If that was you, press the button and choose a new one. If the page asks for a code, it is {{.Code}}. If it was not you, ignore this email and your password stays as it is.',
    buttonText: 'Set a new password',
    // One space: nothing shows. Without a footer the service logs a missing
    // translation on every send, with the code and the address in the log line.
    footerText: ' ',
  },
  verifyemail: {
    subject: 'Confirm your email address',
    preHeader: 'A code to confirm your address.',
    title: 'Confirm your address.',
    greeting: 'Hello,',
    text: 'Press the button to confirm that this address is yours. If the page asks for a code, it is {{.Code}}. If you did not give us this address, ignore this email.',
    buttonText: 'Confirm my address',
    // One space: nothing shows. Without a footer the service logs a missing
    // translation on every send, with the code and the address in the log line.
    footerText: ' ',
  },
  password_change: {
    subject: 'Your PublicPress password is set',
    preHeader: 'If this was not you, reset it now.',
    title: 'Your password is set.',
    greeting: 'Hello,',
    text: 'The password for {{.PreferredLoginName}} has just been set or changed. If that was not you, reset it now from the log-in page.',
    buttonText: 'Log in',
    // One space: nothing shows. Without a footer the service logs a missing
    // translation on every send, with the code and the address in the log line.
    footerText: ' ',
  },
};
