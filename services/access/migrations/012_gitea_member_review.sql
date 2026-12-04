-- Existing rows and v0.1.5 baseline inserts leave this NULL (review required).
ALTER TABLE member_admission_baseline ADD COLUMN gitea_review_required boolean;

-- Only a decision made by the Gitea provisioning policy sets this to true.
ALTER TABLE member_admissions ADD COLUMN gitea_policy_approved boolean;
