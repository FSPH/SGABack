import { Hono } from "hono";
import { ServiceController } from "../controllers/ServiceController.ts";


const services = new Hono();


// Get all services
services.get("/", ServiceController.listAll);

export default services;
