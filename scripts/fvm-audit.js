import "dotenv/config";
import { fileURLToPath } from "node:url";
import { reports, sync } from "../src/statistics/auditSync.js";

const dir=fileURLToPath(new URL("../data/statistics/",import.meta.url));
const query=process.argv[2];
if(query==="sync"){
  const status=await sync(dir);
  console.log(status);
  if(status!=="OK")process.exitCode=1;
}else{
  const files=reports(dir,new Date().toISOString());
  const latest=files["latest.json"];
  if(query && !/^(3|7|14|30|\d{4}-\d{2}-\d{2})$/.test(query))throw Error("Use sync, YYYY-MM-DD, 3, 7, 14 or 30");
  const result=!query?latest:latest.windows[query]??files["days/"+query+".json"]??{date:query,status:"NOT RUN"};
  console.log(JSON.stringify(result,null,2));
}
