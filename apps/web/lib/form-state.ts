export interface FormState { error?: string; ok?: string }
export type FormAction = (prev: FormState, data: FormData) => Promise<FormState>;
