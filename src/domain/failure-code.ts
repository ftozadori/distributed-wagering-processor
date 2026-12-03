export const FailureCode = {
  InsufficientBalance: 'INSUFFICIENT_BALANCE',
  ReversalInsufficientBalance: 'REVERSAL_INSUFFICIENT_BALANCE',
  ReferenceAlreadyReversed: 'REFERENCE_ALREADY_REVERSED',

  ReferenceMismatch: 'REFERENCE_MISMATCH',
  InvalidReferenceKind: 'INVALID_REFERENCE_KIND',
  ReferenceNotProcessed: 'REFERENCE_NOT_PROCESSED',
  ReversalAmountMismatch: 'REVERSAL_AMOUNT_MISMATCH',

  ReferenceNotFound: 'REFERENCE_NOT_FOUND',

  ProcessingFailed: 'PROCESSING_FAILED',
} as const;

export type FailureCode = (typeof FailureCode)[keyof typeof FailureCode];