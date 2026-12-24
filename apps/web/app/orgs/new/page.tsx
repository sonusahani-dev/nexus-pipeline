import { ActionForm } from '../../../components/action-form';
import { createOrgAction } from '../../actions/orgs';

export default function NewOrgPage() {
  return (
    <div className="narrow">
      <h1>Create organization</h1>
      <ActionForm action={createOrgAction} submit="Create organization">
        <label>Name<input name="name" required maxLength={100} /></label>
      </ActionForm>
    </div>
  );
}
