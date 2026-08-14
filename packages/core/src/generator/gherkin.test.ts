import { describe, expect, it } from 'vitest';
import { renderGherkin } from './gherkin.js';
import type { TestCase, TestPlan } from '../types/plan.js';

/**
 * These fixtures are shaped like what `planTests()` actually returns — the
 * kind of case a real LLM plan produces from prompt 02 — so this file doubles
 * as a readable spec of what the Gherkin projection does with real plan
 * output, not just synthetic edge cases.
 */
function makeCase(overrides: Partial<TestCase> = {}): TestCase {
  return {
    id: 'contact-form-rejects-bad-email',
    title: 'Contact form rejects an invalid email',
    category: 'form-validation',
    priority: 'high',
    targetPage: '/contact',
    oracle: 'An error message mentioning "email" appears; the form does not navigate away.',
    oracleTier: 'derived',
    steps: ['Navigate to /contact', 'Fill the Email field with an invalid address', 'Click the Submit button'],
    assertions: ['An error message mentioning "email" is visible next to the Email field', 'The page is still /contact'],
    dataRefs: ['contactForm.invalid[0]'],
    mutating: false,
    rationale: 'Client/server disagreement on email validity is a real, cheap-to-catch defect class.',
    ...overrides,
  };
}

function makePlan(cases: TestCase[]): TestPlan {
  return {
    projectId: 'acme-site',
    generatedAt: '2026-08-14T00:00:00.000Z',
    model: 'gemini-3.1-pro',
    cases,
    outOfScope: [],
  };
}

describe('renderGherkin', () => {
  it('renders one Feature file per route group, sorted', () => {
    const plan = makePlan([
      makeCase({ id: 'zeta-case', targetPage: '/zeta' }),
      makeCase({ id: 'alpha-case', targetPage: '/alpha' }),
    ]);
    const files = renderGherkin(plan);
    expect(files.map((f) => f.relativePath)).toEqual(['features/alpha.feature', 'features/zeta.feature']);
  });

  it('groups cases from the same route pattern into a single feature', () => {
    const plan = makePlan([
      makeCase({ id: 'contact-a', targetPage: '/contact' }),
      makeCase({ id: 'contact-b', targetPage: '/contact/thanks' }),
    ]);
    const files = renderGherkin(plan);
    expect(files).toHaveLength(1);
    expect(files[0]?.relativePath).toBe('features/contact.feature');
    expect(files[0]?.content).toContain('@contact-a');
    expect(files[0]?.content).toContain('@contact-b');
  });

  it('maps the first step to Given, the second to When, and the rest to And', () => {
    const plan = makePlan([makeCase()]);
    const content = renderGherkin(plan)[0]?.content ?? '';
    expect(content).toContain('Given Navigate to /contact');
    expect(content).toContain('When Fill the Email field with an invalid address');
    expect(content).toContain('And Click the Submit button');
  });

  it('maps the first assertion to Then and the rest to And', () => {
    const plan = makePlan([makeCase()]);
    const content = renderGherkin(plan)[0]?.content ?? '';
    expect(content).toContain('Then An error message mentioning "email" is visible next to the Email field');
    expect(content).toContain('And The page is still /contact');
  });

  it('tags id, category, priority, oracle tier, and mutating only when true', () => {
    const plan = makePlan([
      makeCase({ id: 'read-only-case', mutating: false }),
      makeCase({ id: 'writes-case', mutating: true, category: 'form-submit' }),
    ]);
    const content = renderGherkin(plan)[0]?.content ?? '';
    expect(content).toContain('@read-only-case @form-validation @priority-high @oracle-derived');
    expect(content).not.toMatch(/@read-only-case[^\n]*@mutating/);
    expect(content).toContain('@writes-case @form-submit @priority-high @oracle-derived @mutating');
  });

  it('includes the oracle and rationale as comments, and the target page', () => {
    const plan = makePlan([makeCase()]);
    const content = renderGherkin(plan)[0]?.content ?? '';
    expect(content).toContain('# targets: /contact');
    expect(content).toContain('# oracle: An error message mentioning "email" appears');
    expect(content).toContain('# rationale: Client/server disagreement');
  });

  it('lists dataRefs as a comment only when present', () => {
    const withData = renderGherkin(makePlan([makeCase({ dataRefs: ['contactForm.invalid[0]'] })]))[0]?.content ?? '';
    expect(withData).toContain('# data: contactForm.invalid[0]');

    const withoutData = renderGherkin(makePlan([makeCase({ dataRefs: [] })]))[0]?.content ?? '';
    expect(withoutData).not.toContain('# data:');
  });

  it('handles a case with a single step and no When line', () => {
    const plan = makePlan([makeCase({ steps: ['Navigate to /contact'] })]);
    const content = renderGherkin(plan)[0]?.content ?? '';
    expect(content).toContain('Given Navigate to /contact');
    expect(content).not.toContain('When');
  });

  it('handles a case with no steps or assertions without throwing', () => {
    const plan = makePlan([makeCase({ steps: [], assertions: [] })]);
    expect(() => renderGherkin(plan)).not.toThrow();
    const content = renderGherkin(plan)[0]?.content ?? '';
    expect(content).not.toContain('Given');
    expect(content).not.toContain('Then');
  });

  it('collapses embedded newlines and repeated whitespace in free-text fields', () => {
    const plan = makePlan([
      makeCase({
        title: 'Multi\n  line   title',
        steps: ['Step   with\nnewline'],
        assertions: ['Assertion\twith tab'],
      }),
    ]);
    const content = renderGherkin(plan)[0]?.content ?? '';
    expect(content).toContain('Scenario: Multi line title');
    expect(content).toContain('Given Step with newline');
    expect(content).toContain('Then Assertion with tab');
    // No line in the rendered file should itself contain an embedded newline.
    for (const line of content.split('\n')) {
      expect(line.includes('\r')).toBe(false);
    }
  });

  it('names the project id and model in the feature header', () => {
    const content = renderGherkin(makePlan([makeCase()]))[0]?.content ?? '';
    expect(content).toContain('Feature: /contact');
    expect(content).toContain('project acme-site, planned by gemini-3.1-pro');
  });

  it('returns no files for a plan with no cases', () => {
    expect(renderGherkin(makePlan([]))).toEqual([]);
  });
});
