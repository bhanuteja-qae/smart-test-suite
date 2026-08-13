import type { AuthFlow, FieldModel, FormModel, PageNode } from '../types/index.js';

/**
 * Find login and registration forms.
 *
 * Entirely rule-based, deliberately. Everywhere else in this pipeline the model
 * gets to exercise judgement, but a misclassification here ends with the tool
 * creating accounts on somebody's system — so the decision is made from the
 * page's own words and nothing else, and the reasoning is recorded on the flow
 * so a wrong call can be audited rather than guessed at.
 */

/** A form without one of these is not an auth form, whatever it is called. */
function passwordFields(form: FormModel): FieldModel[] {
  return form.fields.filter((field) => field.type === 'password');
}

const REGISTER_WORDS = /\b(register|sign ?up|signup|create account|new user|join|get started)\b/i;
const LOGIN_WORDS = /\b(log ?in|login|sign ?in|signin|authenticate)\b/i;

/** Field whose name, label or placeholder matches — the page's own wording. */
function findField(form: FormModel, pattern: RegExp, exclude?: RegExp): string | null {
  for (const field of form.fields) {
    const haystack = `${field.name} ${field.label ?? ''} ${field.placeholder ?? ''}`;
    if (exclude !== undefined && exclude.test(haystack)) continue;
    if (pattern.test(haystack)) return field.name;
  }
  return null;
}

/**
 * Registration or login?
 *
 * Two password fields is decisive — nothing but registration asks you to confirm
 * a password. Otherwise the submit control's own wording decides, then the route.
 * When nothing points either way the form is left unclassified rather than
 * guessed at: an unclassified form costs coverage, a wrong one costs an account.
 */
function classify(form: FormModel, page: PageNode): { kind: AuthFlow['kind']; evidence: string } | null {
  const passwords = passwordFields(form);
  if (passwords.length === 0) return null;

  // Controls that sit outside any <form> are grouped into one synthetic form, so
  // on a page hosting many independent widgets every unrelated input lands in the
  // same bucket. Tested against a practice site, that merged a multi-step form and
  // a separate password widget into a convincing "registration" — which would have
  // created junk accounts. Structural rules only apply where the structure is real.
  const synthetic = /^implicit-form/.test(form.id);

  if (passwords.length >= 2 && !synthetic) {
    return { kind: 'registration', evidence: 'form has two password fields (password + confirmation)' };
  }

  const submitText = form.submit?.expression ?? '';
  if (REGISTER_WORDS.test(submitText)) {
    return { kind: 'registration', evidence: `submit control reads like registration: ${submitText}` };
  }
  if (LOGIN_WORDS.test(submitText)) {
    return { kind: 'login', evidence: `submit control reads like login: ${submitText}` };
  }

  const route = page.routePattern;
  if (REGISTER_WORDS.test(route)) {
    return { kind: 'registration', evidence: `route says registration: ${route}` };
  }
  if (LOGIN_WORDS.test(route)) {
    return { kind: 'login', evidence: `route says login: ${route}` };
  }

  // An email field alongside a single password, on a page that also offers a
  // registration link, is ambiguous. Say nothing rather than guess.
  return null;
}

export function detectAuthFlows(pages: readonly PageNode[]): AuthFlow[] {
  const flows: AuthFlow[] = [];

  for (const page of pages) {
    for (const form of page.forms) {
      const verdict = classify(form, page);
      if (verdict === null) continue;

      const passwords = passwordFields(form);
      flows.push({
        kind: verdict.kind,
        routePattern: page.routePattern,
        url: page.url,
        formId: form.id,
        fields: {
          username: findField(form, /\b(user ?name|user|login|account)\b/i, /password/i),
          email: findField(form, /\b(e-?mail)\b/i),
          password: passwords[0]?.name ?? null,
          confirmPassword: passwords[1]?.name ?? null,
        },
        submit: form.submit?.expression ?? null,
        evidence: verdict.evidence,
      });
    }
  }

  return flows;
}

/**
 * The pair worth automating: a registration flow to create an account, and a
 * login flow to use it.
 *
 * Returns null unless both exist. Registration alone leaves nowhere to sign in;
 * login alone means the credentials have to come from the user, which is the
 * existing `scripted` auth mode rather than anything new.
 */
export function bootstrappablePair(flows: readonly AuthFlow[]): { register: AuthFlow; login: AuthFlow } | null {
  const register = flows.find((flow) => flow.kind === 'registration');
  const login = flows.find((flow) => flow.kind === 'login');
  if (register === undefined || login === undefined) return null;
  if (register.fields.password === null || login.fields.password === null) return null;

  // Real applications separate the two. Both on one route usually means a demo or
  // practice page hosting sample widgets, not an auth system worth bootstrapping —
  // and acting on that misreading creates accounts that should not exist.
  if (register.routePattern === login.routePattern) return null;

  return { register, login };
}
