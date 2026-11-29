const keyFor=id=>'arc-workspace-branch:'+id
export function restoreWorkspaceBranch(user, branches, storage) {
 const assigned=user.branchName||user.homeBranchName||'Guimba'
 if(!user.allBranches||!['Admin','Superadmin'].includes(user.role))return assigned
 try{
  const selected=storage?.getItem(keyFor(user.id))
  if(selected==='All branches'||(branches||[]).some(b=>b.name===selected))return selected
 }catch{}
 return 'All branches'
}
export function saveWorkspaceBranch(user, branch, storage) {
 if(!user?.id||!user.allBranches||!['Admin','Superadmin'].includes(user.role))return
 try{storage?.setItem(keyFor(user.id),branch)}catch{}
}
export function clearWorkspaceBranch(user, storage) {
 if(!user?.id)return
 try{storage?.removeItem(keyFor(user.id))}catch{}
}
