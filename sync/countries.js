// Where we can sell: the countries in which Stripe Managed Payments takes care
// of the tax on digital products sold from Norway. Elsewhere we would owe it
// ourselves, so those countries are closed.
// https://docs.stripe.com/payments/managed-payments/tax-compliance (2026-12-26)
export const COVERED_COUNTRIES = new Set((
  'CM EG GH KE NG UG ZA ZM ZW ' + // Africa
  'AM AU AZ BN GE HK ID IL IN JP KG KR KW KZ LA MO MY NP NZ PH QA SA SG TH TJ TR TW VN ' + // Asia Pacific
  'AL BY CH GB GI IS LI MD NO RS UA ' + // Europe
  'AT BE BG CY CZ DE DK EE ES FI FR GR HR HU IE IT LT LU LV MT NL PL PT RO SE SI SK ' + // European Union
  'BB BM KY MX VG ' + // Latin America and the Caribbean
  'CA US' // North America
).split(' '));
