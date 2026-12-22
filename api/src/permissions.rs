#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Permission {
    TotpRead,
    TotpWrite,
    TotpDelete,
    UsersRead,
    UsersDisable,
    DbExport,
    BrandingWrite,
}

pub fn allows(role: &str, permission: Permission) -> bool {
    match role {
        "admin" => true,
        "user" => matches!(
            permission,
            Permission::TotpRead | Permission::TotpWrite | Permission::TotpDelete
        ),
        _ => false,
    }
}

pub fn owns_entry(actor_id: i64, owner_id: i64) -> bool {
    actor_id == owner_id
}

pub fn can_touch_totp(
    role: &str,
    permission: Permission,
    actor_id: i64,
    owner_id: i64,
) -> bool {
    allows(role, permission) && owns_entry(actor_id, owner_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn user_is_denied_admin_permissions_and_admin_is_allowed() {
        for permission in [
            Permission::UsersRead,
            Permission::UsersDisable,
            Permission::DbExport,
            Permission::BrandingWrite,
        ] {
            assert!(!allows("user", permission));
            assert!(allows("admin", permission));
        }
    }

    #[test]
    fn totp_access_requires_the_same_user_id_for_both_roles() {
        for role in ["user", "admin"] {
            assert!(can_touch_totp(role, Permission::TotpRead, 1, 1));
            assert!(!can_touch_totp(role, Permission::TotpRead, 1, 2));
            assert!(!can_touch_totp(role, Permission::TotpDelete, 4, 5));
            assert!(!can_touch_totp(role, Permission::TotpWrite, 9, 3));
        }
    }
}
