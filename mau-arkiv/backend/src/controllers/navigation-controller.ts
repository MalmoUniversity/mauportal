
import { Request, Response } from "express";
import { injectable } from "tsyringe";
import { PortalConfigParser } from "../core/utils/portal-config-parser";
import navigationManager from "../models/navigation/navigation-manager";
import { MenuItem, NavigationItem } from "@mau-arkiv/shared";
import config from 'config';
import logger from "../core/utils/logger";
import { BaseController } from "./base-controller";
import { RequestContext } from "../services/request-context.service";
import { canAccessNavigationBranch } from "../core/access";

@injectable()
export class NavigationController extends BaseController {
    constructor(requestContext: RequestContext) {
        super(requestContext);
    }
   
    /**
     * Get the parsed JSON of mau-portal configuration.
     * 
     * It is intended to be used for debugging and development purposes.
    */
    getParsedJson(req: Request, res: Response): void {
        
        if(!config.has('portal-config.debug') || config.get('portal-config.debug') !== true) {
            logger.warn('Attempt to access navigation config in non-debug mode', { user: this.currentUser?.email });
            res.status(403).json({ error: 'Access denied' });
            return;
        }

        try {
            const configRoot: string = config.get('portal-config.path');
            const configPath: string = config.get('portal-config.root-file');
            
            if (this.currentUser) {
                logger.debug('Navigation request from user', { user: this.currentUser.email });
            }
        
            logger.debug('Parsing navigation configuration', { configRoot, configPath });
            
            const parser = new PortalConfigParser(configRoot);
            const jsonData = parser.getJson(configPath);
            
            logger.info('Navigation configuration parsed successfully');
            res.json(jsonData);
        } catch (err: any) {
            logger.error("Error reading config file", { 
                error: err.message,
                stack: err.stack 
            });
            res.status(500).json({ error: err.message });
        }
    }

    /**
     * Get the navigation items. 
     * 
     * This is the API endpoint to get all navigation items
     * It is intended to be used for debugging and development purposes.
     * @param req the http request object
     * @param res the http response object
     */
    getNavigationItems(req: Request, res: Response): void {
        logger.debug('Getting all navigation items');
        
        if(!config.has('portal-config.debug') || config.get('portal-config.debug') !== true) {
            logger.warn('Attempt to access navigation items in non-debug mode', { user: this.currentUser?.email });
            res.status(403).json({ error: 'Access denied' });
            return;
        }

        try {
            const items = navigationManager.getValue();
            logger.info('Navigation items retrieved', { count: items.length }); 
            res.json(items);
        } catch (error) {
            logger.error('Error retrieving navigation items', { 
                error: error instanceof Error ? error.message : error 
            });
            res.status(500).json({ error: 'Internal server error' });
        }
    }

    /**
     * This method retrieves a specific navigation item based on the provided UID. It also checks if the current user has permission to access the item and its children.
     * 
     * @param req 
     * @param res 
     * @returns 
     */
    getItem(req: Request, res: Response): void {
        const uid = req.params.uid;
        
        logger.debug('Getting navigation item', { uid });
        
        try {
            const item = navigationManager.getValue().find(x => x.uid === uid);

            if (!this.canAccessItem(item)) {
                this.forbidden(res, 'You do not have permission to access this content');
                return;
            }

            const children = navigationManager.getValue().filter(x => x.parentUid === uid);
            
            
            // Check each children and see if user roles has a group that exitsts in privilegeGroups then set the permitted to true otherwise false
            children.forEach(child => {

                child.permitted = child.form ? this.hasPrivilege(item?.privilegeGroups) : this.hasPrivilege(child.privilegeGroups);
            });

            if (item) {
                const response = {
                    item: MenuItem.of(item), 
                    children: children.map(c => MenuItem.of(c))
                };
                
                logger.info('Navigation item found', { 
                    uid, 
                    itemTitle: item.title,
                    childrenCount: children.length 
                });
                
                res.json(response);
            } else {
                logger.warn('Navigation item not found', { uid });
                res.status(404).json({ error: "Item not found", uid });
            }
        } catch (error) {
            logger.error('Error retrieving navigation item', { 
                uid,
                error: error instanceof Error ? error.message : error 
            });
            res.status(500).json({ error: 'Internal server error' });
        }
    }

}